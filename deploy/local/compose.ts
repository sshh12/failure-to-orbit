/**
 * The Docker forms of the local stack (ARCHITECTURE 16.4): `--compose` (deploy/local/compose.yml: the roles in
 * the pinned image, the Postgres 18 image Railway's template is built on, MinIO as the S3 store for the dump
 * and the upload and presign scripts) and `--db=docker` (the host stack with the compose file's `postgres`
 * service in place of the embedded cluster, behind the same DATABASE_URL on the same port).
 *
 * Machine rule (2026-11-12, the lead): the Docker VM must be capped before any of this runs. The launcher
 * refuses unless %UserProfile%\.wslconfig caps the WSL 2 VM at 6 GB or less (ARCHITECTURE 16.4). It starts
 * the Docker daemon if it is stopped and stops what it started. The packs bucket of the compose form is the
 * stand-in as a role of the image (`packs-store`, ROLES=standin) over data/packs bind-mounted read-only: on
 * this machine no container reaches a process on the Windows host (measured on the first compose run), so the
 * host's stand-in cannot serve them. Never the plain-file tile tree through a bind mount.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMPOSE_FILE = path.join(REPO, 'deploy', 'local', 'compose.yml');

/** The WSL 2 memory cap in GB from .wslconfig, or null when there is none. */
export function wslMemoryCapGb(file = path.join(os.homedir(), '.wslconfig')): number | null {
  if (!fs.existsSync(file)) return null;
  let section = '';
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    const s = /^\[(.+)\]$/.exec(line);
    if (s) {
      section = s[1]!.toLowerCase();
      continue;
    }
    const m = /^memory\s*=\s*(\d+(?:\.\d+)?)\s*(GB|MB)$/i.exec(line);
    if (section === 'wsl2' && m) return m[2]!.toUpperCase() === 'GB' ? Number(m[1]) : Number(m[1]) / 1024;
  }
  return null;
}

export function assertDockerAllowed(): void {
  const cap = wslMemoryCapGb();
  if (cap === null || cap > 6) {
    throw new Error(
      `the Docker forms need the WSL 2 VM capped at 6 GB in %UserProfile%\\.wslconfig (found ${cap === null ? 'no cap' : `${cap} GB`}); ` +
        'the machine has bug-checked under load and an uncapped VM is not run beside it (docs/OPEN_QUESTIONS_V2.md, "Small things")',
    );
  }
}

const docker = (args: string[], timeoutMs = 60_000): { status: number; out: string } => {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};

/** Make sure the daemon runs; returns true when this call started it (so the caller stops it again). */
export async function ensureDaemon(say: (l: string) => void): Promise<boolean> {
  if (docker(['info'], 15_000).status === 0) return false;
  say('starting Docker Desktop');
  const r = docker(['desktop', 'start', '--timeout', '180'], 200_000);
  if (r.status !== 0) throw new Error(`docker desktop start failed: ${r.out.trim()}`);
  if (docker(['info'], 30_000).status !== 0) throw new Error('the Docker daemon did not come up');
  return true;
}

export function stopDaemon(say: (l: string) => void): void {
  say('stopping Docker Desktop (this launcher started it)');
  docker(['desktop', 'stop'], 120_000);
}

/**
 * `--db=docker`: the compose file's Postgres 18 service alone (project fto-<name>), on the stack's Postgres port,
 * with production's cluster settings; refused like the embedded one if the cluster is not UTF8 / builtin.
 */
export async function startDockerPostgres(
  name: string,
  fresh: boolean,
  say: (l: string) => void,
): Promise<{ readyMs: number; facts: import('../roles/hello').ClusterFacts; stop: () => Promise<void> }> {
  assertDockerAllowed();
  const project = `fto-${name}`.toLowerCase();
  const started = await ensureDaemon(say);
  if (fresh) docker(['compose', '-f', COMPOSE_FILE, '-p', project, 'down', '-v'], 120_000);
  const t0 = performance.now();
  const up = spawnSync('docker', ['compose', '-f', COMPOSE_FILE, '-p', project, 'up', '-d', '--wait', 'postgres'], { stdio: 'inherit', timeout: 300_000 });
  if (up.status !== 0) throw new Error('docker compose up postgres failed');
  const readyMs = performance.now() - t0;
  const { default: pg } = await import('pg');
  const { clusterFacts, productionLocale } = await import('../roles/hello');
  const c = new pg.Client({ connectionString: 'postgres://postgres:stack-local@127.0.0.1:47220/fto' });
  await c.connect();
  const facts = await clusterFacts(c);
  await c.end();
  const stop = async (): Promise<void> => {
    // down, not stop: no container is left behind (docker ps -a stays empty); the named volume keeps the
    // cluster for the next run, as the embedded cluster's data directory does.
    docker(['compose', '-f', COMPOSE_FILE, '-p', project, 'down'], 120_000);
    if (started) stopDaemon(say);
  };
  if (!productionLocale(facts)) {
    await stop();
    throw new Error(`the Postgres container of ${project} is ${facts.serverEncoding} with the ${facts.localeProvider} locale provider and locale ${facts.locale ?? 'unknown'}; refusing it (run with --fresh)`);
  }
  say(`postgres (container ${project}) ${facts.serverVersionNum} ${facts.serverEncoding}/${facts.localeProvider} ready in ${readyMs.toFixed(0)} ms`);
  return { readyMs, facts, stop };
}

export interface ComposeRun {
  name: string;
  opts: { shape: string; page: string; compose: boolean; db: string; fresh: boolean };
  command: string[];
  takeLock: () => void;
  releaseLock: () => void;
  say: (line: string) => void;
}

const quoteArg = (a: string): string => (/^[A-Za-z0-9_\-./:=@,+\\*]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);

/**
 * Bring the compose stack up (project fto-<name>), run the command with STACK_URL (the shell in the image),
 * STACK_ENDPOINTS and COMPOSE_PROJECT set, and take everything down again.
 */
export async function runCompose(o: ComposeRun): Promise<number> {
  assertDockerAllowed();
  if (o.opts.shape !== 'combined') throw new Error('the compose form runs the combined shape (the suites of 28.6 that need signals and the pinned build)');
  o.takeLock();
  const project = `fto-${o.name}`.toLowerCase();
  const dataDir = path.join(REPO, 'data', 'stack', o.name);
  fs.mkdirSync(dataDir, { recursive: true });
  let started = false;
  const env = { ...process.env, COMPOSE_PROJECT_NAME: project };
  try {
    started = await ensureDaemon(o.say);
    if (o.opts.fresh) docker(['compose', '-f', COMPOSE_FILE, '-p', project, 'down', '-v'], 120_000);
    const up = spawnSync('docker', ['compose', '-f', COMPOSE_FILE, '-p', project, 'up', '-d', '--build', '--wait'], { stdio: 'inherit', env, timeout: 900_000 });
    if (up.status !== 0) {
      // What failed, before everything is taken down: the services' states and the last lines of their logs.
      const ps = docker(['compose', '-f', COMPOSE_FILE, '-p', project, 'ps', '-a', '--format', '{{.Service}} {{.State}} {{.Health}}'], 60_000);
      o.say(`compose services:\n${ps.out.trim()}`);
      const logs = docker(['compose', '-f', COMPOSE_FILE, '-p', project, 'logs', '--no-color', '--tail', '40', 'shell', 'game'], 60_000);
      fs.writeFileSync(path.join(dataDir, 'compose-up-failed.log'), logs.out);
      o.say(`the last log lines of shell and game: ${path.relative(REPO, path.join(dataDir, 'compose-up-failed.log'))}\n${logs.out.trim().split(/\r?\n/).slice(-25).join('\n')}`);
      throw new Error('docker compose up failed');
    }
    const endpointsFile = path.join(dataDir, 'endpoints.json');
    const ep = (await (await fetch('http://127.0.0.1:47202/endpoints.json')).text()).trim();
    fs.writeFileSync(endpointsFile, `${ep}\n`);
    o.say(`compose stack ${project} up; page http://127.0.0.1:47202`);
    if (o.command.length === 0) {
      o.say('no command: running until interrupted');
      await new Promise<never>(() => undefined);
    }
    return await new Promise<number>((resolve) => {
      const c = spawn(o.command.map(quoteArg).join(' '), { stdio: 'inherit', shell: true, cwd: REPO, env: { ...env, STACK_URL: 'http://127.0.0.1:47202', STACK_ENDPOINTS: endpointsFile, COMPOSE_PROJECT: project, COMPOSE_FILE } });
      c.on('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    docker(['compose', '-f', COMPOSE_FILE, '-p', project, 'down'], 180_000);
    if (started) stopDaemon(o.say);
    o.releaseLock();
  }
}

/**
 * The program entry: one Node program, one image, roles selected by configuration.
 *
 *   ROLES=shell            the static front end with the packs mirror (stage 0's `shell` service)
 *   ROLES=game             the server process: gateway, HTTP, store and the simulation's thread
 *   ROLES=dump             the cron job: runs once and exits with its result
 *   ROLES=packs            the packs mirror as a process of its own
 *
 * It starts each named role from the role manifest and hands it the shared services: the logger, the egress
 * meter (one per process), the build identity, the process's HTTP router on PORT and, where the packs
 * credential and a pack-sets source are configured, the pack-list service. /healthz answers 200 only when
 * every role of the process is healthy, /readyz only when every role serves now; both name each role's state
 * and how long it has stood in it (deploy/fault.ts). Every response that no role meters on a route of its own counts
 * against the `public` egress budget (then 429 until 00:00 UTC). The first refusal of a day at each limit is a line in
 * the log (`egress-refused`).
 *
 * Stopping: SIGTERM (Railway) drains every role until RAILWAY_DEPLOYMENT_DRAINING_SECONDS from the signal,
 * then exits. Windows cannot deliver SIGTERM to another process, so the local stack sends
 * POST /_ctl/stop with the header x-stack-token equal to STACK_CONTROL_TOKEN instead (only when that
 * variable is set; production never sets it), and the seconds it gives in x-drain-s.
 */
import http from 'node:http';
import { isMainThread, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { readBuildIdentity } from './buildInfo';
import { healthDocument, installFaultHandlers, type FaultDoor } from './fault';
import { bucketFromEnv } from './packs/bucket';
import { createPackListService, mirrorFromEnv, packSetsFromEnv, type PackListService } from './packs/packList';
import { EgressMeter, shellBudgetsFromEnv, variableOf } from './roles/egress';
import { admitPublic, json } from './roles/http';
import { createLogger } from './roles/log';
import { parseRoles, ROLE_MANIFEST } from './roles/manifest';
import { UpgradeTable, type RoleContext, type RoleHandle, type RouteHandler } from './roles/types';

const env = process.env;
const self = fileURLToPath(import.meta.url);
const build = readBuildIdentity(self);
// A worker thread started from this bundle (the derating benchmark's) runs its own module, not the roles.
const workerKind = isMainThread ? null : (workerData as { kind?: string } | null)?.kind ?? null;
const roles = workerKind ? [] : parseRoles(env.ROLES);
const log = createLogger({ roles: roles.map((r) => r.name).join(','), build: build.buildId });
/** The roles' own ends for a fault, as each starts (deploy/fault.ts: an uncaught exception or rejection goes through them). */
const doors: FaultDoor[] = [];

function packListService(): PackListService | null {
  const bucket = bucketFromEnv('PACKS', env);
  const mirror = mirrorFromEnv(env);
  if (!bucket && !mirror) return null;
  // Read once: the server stands on these tiles until it ends, so its clients are handed the same ones until then.
  const doc = packSetsFromEnv(env);
  const order = (env.PACK_MIRROR_ORDER ?? 'bucket,mirror').split(',').map((s) => s.trim()) as ('bucket' | 'mirror')[];
  return createPackListService({ bucket, mirror, order, sets: () => doc, now: () => Date.now() });
}

async function main(): Promise<void> {
  log.info('start', { node: process.version, pid: process.pid, buildId: build.buildId, commit: build.commit, roles: roles.map((r) => r.name) });
  const egress = new EgressMeter({
    ...shellBudgetsFromEnv(env),
    // (The boot pack then comes from the bucket: nobody is turned away.)
    refusing: (route, limit, opensInS) => void (route !== 'boot' && log.warn('egress-refused', { route, limit, variable: variableOf(route, limit), opensInS })),
  });
  const handlers: RouteHandler[] = [];
  const upgrades = new UpgradeTable();
  const meteredBy: ((path: string) => boolean)[] = [];
  const modules = await Promise.all(roles.map(async (r) => ({ ...r, mod: (await ROLE_MANIFEST[r.role]!.load()).default })));
  const services = modules.some((m) => m.mod.kind === 'service');
  const port = services ? Number(env.PORT ?? 8080) : null;
  const packList = packListService();
  const handles: { name: string; h: RoleHandle & { done?: Promise<number> } }[] = [];
  for (const m of modules) {
    const ctx: RoleContext = {
      name: m.name,
      env,
      log: log.child({ role: m.name }),
      egress,
      build,
      http: {
        add: (h, opts) => {
          handlers.push(h);
          if (opts?.metered) meteredBy.push(opts.metered);
        },
        upgrade: (p, h) => upgrades.add(p, h),
        port,
      },
      services: { packList },
    };
    const h = await m.mod.start(ctx);
    handles.push({ name: m.name, h });
    if (h.fault) doors.push((why, fields) => h.fault!(why, fields));
  }

  let stopping = false;
  const stop = async (reason: string, deadlineMs: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info('stop', { reason, deadlineInS: (deadlineMs - Date.now()) / 1000 });
    await Promise.all(handles.map(({ h }) => h.drain(reason, deadlineMs).catch((e: unknown) => log.error('drain-failed', { error: (e as Error).message }))));
    log.info('exit', { reason });
    process.exit(0);
  };

  if (port !== null) {
    const server = http.createServer(async (req, res) => {
      try {
        const p = (req.url ?? '/').split('?')[0]!;
        // Every response no role meters itself counts against the public budget (a hard stop: 429 past it).
        if (!meteredBy.some((f) => f(p)) && !admitPublic(egress, req, res, p)) return;
        if (p === '/healthz' || p === '/readyz') {
          // Public: whether each role is healthy (/healthz, the platform's check) or serving (/readyz), its state and how
          // long it has stood in it; nothing of its detail (errors stay in the log). deploy/fault.ts `healthDocument`.
          const d = healthDocument(handles.map(({ name, h }) => ({ name, health: () => h.health() })), build, p === '/healthz' ? 'health' : 'ready');
          json(res, d.status, d.body, d.headers);
          return;
        }
        if (p === '/_ctl/stop' && req.method === 'POST' && env.STACK_CONTROL_TOKEN && req.headers['x-stack-token'] === env.STACK_CONTROL_TOKEN) {
          json(res, 202, { stopping: true });
          void stop('control', Date.now() + Number(req.headers['x-drain-s'] ?? 2) * 1000);
          return;
        }
        for (const h of handlers) if (await h(req, res)) return;
        res.writeHead(404, { 'Content-Length': '0', 'Cache-Control': 'no-store' }).end();
      } catch (e) {
        log.error('request-failed', { url: req.url, error: (e as Error).message });
        if (!res.headersSent) res.writeHead(500, { 'Content-Length': '0' }).end();
        else res.destroy();
      }
    });
    // A WebSocket arrives as an upgrade request: the role that registered its path owns the socket (a gateway).
    server.on('upgrade', (req, socket, head) => void upgrades.dispatch(req, socket, head));
    server.keepAliveTimeout = 65_000;
    await new Promise<void>((resolve) => server.listen(port, env.HOST ?? '0.0.0.0', resolve));
    log.info('listening', { port });
  }

  const drainS = Number(env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS ?? 0);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void stop(sig, Date.now() + drainS * 1000));

  const jobs = handles.filter(({ h }) => h.done);
  if (!services && jobs.length > 0) {
    const codes = await Promise.all(jobs.map(({ h }) => h.done!.catch((e: unknown) => (log.error('job-failed', { error: (e as Error).message }), 1))));
    const code = codes.find((c) => c !== 0) ?? 0;
    log.info('job-exit', { code });
    process.exit(code);
  }
}

if (workerKind === 'derating-worker') void import('./bench/derating');
else if (workerKind === null) {
  // A THROW NOTHING CAUGHT is one line in the log and the end of the process through the roles' own door (review 2 of
  // server-persistence, finding 5 (c); deploy/fault.ts).
  installFaultHandlers({ proc: process, log, doors: () => doors, exit: (code) => process.exit(code) });
  main().catch((e: unknown) => {
    log.error('fatal', { error: (e as Error).message });
    process.exit(1);
  });
}

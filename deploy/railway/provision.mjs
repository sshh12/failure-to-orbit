#!/usr/bin/env node
/**
 * The deployment on Railway (Hobby plan), with the logged-in CLI. Idempotent; the procedure is docs/OPERATIONS.md.
 *
 *   node deploy/railway/provision.mjs services [--retune] [--dry-run]   postgres, game, shell and dump with their settings,
 *                                   volume, domains and variables, then the packs bucket's CORS rule. What follows from the
 *                                   deployment is set every time; what an operator tunes (limits, the admission cap, the
 *                                   operator's token, credentials...) is set once and kept. --retune sets the game's limits
 *                                   and its admission cap to what this file says all the same. --dry-run changes nothing and
 *                                   prints names, never values
 *   node deploy/railway/provision.mjs cors [--dry-run]       let the pages of the shell's domains read the packs bucket
 *   node deploy/railway/provision.mjs deploy <service> [<commit>]   upload a clean export of the commit (HEAD; tracked
 *                                   files only, never .env or data/), build deploy/Dockerfile and wait until it runs.
 *                                   Exit 1 when it does not: the deployment before it still runs. An older commit is a
 *                                   rollback
 *   node deploy/railway/provision.mjs status <service>       its latest deployments
 *   node deploy/railway/provision.mjs ids                    the project, environment and service ids
 *   node deploy/railway/provision.mjs ops <role>             run an operator job role once in a temporary service `ops`
 *                                   (pgsettings: ALTER SYSTEM to production's values; derating: the CPU benchmark;
 *                                   "wipe lobby": drop the universe; "restore [<key>]": put a database copy back)
 *   node deploy/railway/provision.mjs ops-delete             delete the temporary service
 *   node deploy/railway/provision.mjs seal [<service>,...]   seal the credentials (irreversible); seal-state lists them
 *
 * Secrets reach Railway on stdin, never on a command line, and are never printed. Every call names the project id below.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PROJECT = '7cc16fa5-1790-44e6-8087-4e75673a5a7a';
export const ENVIRONMENT = '11958a85-d81f-4639-9d77-90bbef65e27b';
const REGION = 'us-east4-eqdc4a';
const PG_IMAGE = 'ghcr.io/railwayapp-templates/postgres-ssl:18';
const INITDB_ARGS = '--encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8';

/** The CLI binary: RAILWAY_BIN, else the executable behind npm's shim on Windows, else `railway` on PATH. */
export function railwayBin() {
  if (process.env.RAILWAY_BIN) return process.env.RAILWAY_BIN;
  if (process.platform === 'win32' && process.env.APPDATA) {
    const exe = path.join(process.env.APPDATA, 'npm', 'node_modules', '@railway', 'cli', 'bin', 'railway.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return 'railway';
}
const RAILWAY = railwayBin();

export function rw(args, input, cwd = REPO) {
  const r = spawnSync(RAILWAY, args, { cwd, encoding: 'utf8', input, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`railway ${args.filter((a) => !a.includes('=')).join(' ')}: ${[r.stdout, r.stderr, r.error ? String(r.error) : ""].join(" ").trim().slice(0, 2000)}`);
  return r.stdout;
}

/** A GraphQL call through `railway api`; variables travel on stdin. */
export function gql(query, variables = {}) {
  const out = rw(['api', query.replace(/\s+/g, ' '), '--variables', '@-'], JSON.stringify(variables));
  const j = JSON.parse(out);
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

export function services() {
  const d = gql(`query($p:String!){ project(id:$p){ services { edges { node { id name } } } } }`, { p: PROJECT });
  return Object.fromEntries(d.project.services.edges.map((e) => [e.node.name, e.node.id]));
}

const DRY = process.argv.includes('--dry-run');
const RETUNE = process.argv.includes('--retune');
/** Of what is set once and kept, what `--retune` sets again. */
const TUNED = ['ADMISSION_CAP'];
/** Carry out a change and say its name; in a dry run only say it. */
function change(what, carryOut) {
  console.log(`${DRY ? 'would: ' : ''}${what}`);
  return DRY ? null : carryOut();
}

/** The service's id; null in a dry run for one that is not there yet. */
function ensureService(name) {
  const have = services();
  return have[name] ?? change(`create service ${name}`, () => gql(`mutation($i:ServiceCreateInput!){ serviceCreate(input:$i){ id name } }`, { i: { projectId: PROJECT, name } }).serviceCreate.id);
}

function update(name, serviceId, input) {
  change(`${name}: settings ${Object.keys(input).join(', ')}`, () => gql(`mutation($s:String!,$e:String!,$i:ServiceInstanceUpdateInput!){ serviceInstanceUpdate(serviceId:$s, environmentId:$e, input:$i) }`, { s: serviceId, e: ENVIRONMENT, i: input }));
}

/** CPU and memory limits, where the service has none of its own yet; the game's with `--retune` too. */
function limits(name, serviceId, vCPUs, memoryGB) {
  if (!(RETUNE && name === 'game') && serviceId !== null && gql('query($e:String!,$s:String!){ serviceInstanceLimitOverride(environmentId:$e, serviceId:$s) }', { e: ENVIRONMENT, s: serviceId }).serviceInstanceLimitOverride) return;
  change(`${name}: limits ${vCPUs} vCPU, ${memoryGB} GB`, () => gql(`mutation($i:ServiceInstanceLimitsUpdateInput!){ serviceInstanceLimitsUpdate(input:$i) }`, { i: { environmentId: ENVIRONMENT, serviceId, vCPUs, memoryGB } }));
}

export function setVars(serviceId, variables) {
  gql(`mutation($i:VariableCollectionUpsertInput!){ variableCollectionUpsert(input:$i) }`, { i: { projectId: PROJECT, environmentId: ENVIRONMENT, serviceId, variables, skipDeploys: true } });
}

/** Every variable of the environment by name, service and whether it is sealed: a sealed one is in this list alone. */
function variableNames() {
  return gql('query($id:String!){ environment(id:$id){ variables(first:500){ edges{ node{ name isSealed serviceId } } } } }', { id: ENVIRONMENT }).environment.variables.edges.map((e) => e.node);
}

/** Set what follows from the deployment, and of what is set once whatever the service does not have. */
function provisionVariables(name, serviceId, { always, once }) {
  const have = new Set(variableNames().filter((v) => serviceId !== null && v.serviceId === serviceId).map((v) => v.name));
  const missing = Object.fromEntries(Object.entries(once).filter(([k]) => !have.has(k) || (RETUNE && TUNED.includes(k))));
  const kept = Object.keys(once).filter((k) => !(k in missing));
  if (kept.length > 0) console.log(`${name}: kept as they are: ${kept.join(', ')}`);
  change(`${name}: variables ${[...Object.keys(always), ...Object.keys(missing).map((k) => `${k} (${have.has(k) ? 'anew' : 'new'})`)].join(', ')}`, () => setVars(serviceId, { ...always, ...missing }));
}

export function bucketCreds(name) {
  return JSON.parse(rw(['bucket', 'credentials', '--bucket', name, '--json']));
}

/** The domains of a service, its own before Railway's; one is made where it has none. */
function domainsOf(name, serviceId) {
  const d = serviceId === null ? null : gql(`query($p:String!,$e:String!,$s:String!){ domains(projectId:$p, environmentId:$e, serviceId:$s){ customDomains { domain } serviceDomains { domain } } }`, { p: PROJECT, e: ENVIRONMENT, s: serviceId }).domains;
  const have = d ? [...d.customDomains, ...d.serviceDomains].map((x) => x.domain) : [];
  if (have.length > 0) return have;
  const made = change(`${name}: a domain`, () => gql(`mutation($i:ServiceDomainCreateInput!){ serviceDomainCreate(input:$i){ domain } }`, { i: { environmentId: ENVIRONMENT, serviceId, targetPort: 8080 } }).serviceDomainCreate.domain);
  return [made ?? `${name}.invalid`];
}

/** The tick a new lobby's clocks count from (`LOBBY_EPOCH_TICK`): the value the local stack and every suite run with. A lobby keeps the one it was first given. */
export const LOBBY_EPOCH_TICK = '112588900000';

/** A bucket's variables: where it is follows from the deployment, the key pair is set once (a sealed one is never touched). */
const bucketVars = (prefix, c) => ({
  always: { [`${prefix}_BUCKET`]: c.bucketName, [`${prefix}_ENDPOINT`]: c.endpoint, [`${prefix}_REGION`]: c.region, [`${prefix}_PATH_STYLE`]: c.urlStyle === 'path' ? '1' : '0' },
  once: { [`${prefix}_ACCESS_KEY_ID`]: c.accessKeyId, [`${prefix}_SECRET_ACCESS_KEY`]: c.secretAccessKey },
});

/**
 * The game service's variables: everything the process reads that has no default fit for production (the definitions are
 * the image's own, the tiles come from the packs). `opsToken` is the operator's own or a new random one: Railway shows it
 * to whoever may open the service's variables, and it is printed nowhere.
 */
export function gameVariables({ shellDomain, opsToken = randomBytes(24).toString('hex'), packs }) {
  const bucket = bucketVars('PACKS', packs);
  return {
    always: {
      ROLES: 'game',
      PORT: '8080',
      DATABASE_URL: '${{postgres.DATABASE_URL}}',
      RAILWAY_DEPLOYMENT_DRAINING_SECONDS: String(GAME_DRAIN_S),
      MIRROR_BASE: `https://${shellDomain}/p/`,
      MIRROR_MODE: 'slices',
      // (The pack list states the slice size and slice URLs carry it: the shell needs no setting of its own.)
      MIRROR_SLICE_BYTES: String(256 * 1024),
      // Nothing but Railway's edge opens a socket to a service (server/address.ts).
      TRUSTED_PROXIES: 'edge',
      ...bucket.always,
    },
    once: { ADMISSION_CAP: '60', LOBBY_NAME: 'Public', LOBBY_REGION: 'us-east', LOBBY_EPOCH_TICK, OPS_TOKEN: opsToken, ...bucket.once },
  };
}

/** The shell's: what the page is told of the game, on a secure page over secure addresses. */
export function shellVariables({ gameDomain, packs }) {
  const bucket = bucketVars('PACKS', packs);
  return {
    always: { ROLES: 'shell', PORT: '8080', TRUSTED_PROXIES: 'edge', ENDPOINT_GATE: `wss://${gameDomain}`, ENDPOINT_API: `https://${gameDomain}`, ENDPOINT_PUB: `https://${gameDomain}`, ...bucket.always },
    once: bucket.once,
  };
}

/**
 * Seconds the game has from SIGTERM. A server whose successor flies another version goes on for up to ten minutes (`DRAIN_MAX_S`,
 * server/roles/leaving.ts) for the flights that one could not take up, and has the rest to freeze and write; any other is gone in seconds.
 */
const GAME_DRAIN_S = 620;

function provisionServices() {
  const given = process.env.OPS_TOKEN;
  if (given && given.length < 16) throw new Error('OPS_TOKEN must be at least 16 characters');
  const region = { multiRegionConfig: { [REGION]: { numReplicas: 1 } } };

  // postgres: the template's image at major 18, its volume, the cluster settings BEFORE the first boot.
  const pgId = ensureService('postgres');
  if (!variableNames().some((v) => pgId !== null && v.serviceId === pgId && v.name === 'POSTGRES_PASSWORD')) {
    change('postgres: the cluster\'s variables and a new password', () =>
      setVars(pgId, {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
        POSTGRES_DB: 'railway',
        PGDATA: '/var/lib/postgresql/data/pgdata',
        PGPORT: '5432',
        POSTGRES_INITDB_ARGS: INITDB_ARGS,
        SSL_CERT_DAYS: '820',
        RAILWAY_DEPLOYMENT_DRAINING_SECONDS: '60',
        DATABASE_URL: 'postgresql://${{POSTGRES_USER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/${{POSTGRES_DB}}',
      }));
  }
  const vols = gql(`query($p:String!){ project(id:$p){ volumes { edges { node { volumeInstances { edges { node { serviceId } } } } } } } }`, { p: PROJECT }).project.volumes.edges.flatMap((e) => e.node.volumeInstances.edges.map((v) => v.node.serviceId));
  if (pgId === null || !vols.includes(pgId)) change('postgres: a volume', () => gql(`mutation($i:VolumeCreateInput!){ volumeCreate(input:$i){ id } }`, { i: { projectId: PROJECT, environmentId: ENVIRONMENT, serviceId: pgId, mountPath: '/var/lib/postgresql/data' } }));
  update('postgres', pgId, { ...region, restartPolicyType: 'ALWAYS', source: { image: PG_IMAGE } });
  limits('postgres', pgId, 1, 0.5);

  // The three roles of the one image, built by Railway from the Dockerfile. A new game process is healthy when it has its
  // ground and waits for the lease (server/health.ts), not when it serves: the old one gives the lease up only when it is
  // told to stop, which Railway does once the new one is healthy. A check of /readyz would wait for ever.
  // (Nothing is watched: a deploy that Railway skips, since no file of its list changed, is one that went missing.)
  const image = { ...region, dockerfilePath: 'deploy/Dockerfile', watchPatterns: [] };
  const gameId = ensureService('game');
  update('game', gameId, { ...image, healthcheckPath: '/healthz', healthcheckTimeout: 300, drainingSeconds: GAME_DRAIN_S, restartPolicyType: 'ALWAYS' });
  limits('game', gameId, 8, 8);
  const shellId = ensureService('shell');
  update('shell', shellId, { ...image, healthcheckPath: '/healthz', healthcheckTimeout: 120, restartPolicyType: 'ALWAYS' });
  limits('shell', shellId, 1, 0.5);
  const dumpId = ensureService('dump');
  update('dump', dumpId, { ...image, cronSchedule: '7 * * * *', restartPolicyType: 'NEVER' });
  limits('dump', dumpId, 1, 0.5);

  const [gameDomain] = domainsOf('game', gameId);
  const [shellDomain] = domainsOf('shell', shellId);
  const packs = bucketCreds('packs');
  provisionVariables('game', gameId, gameVariables({ shellDomain, packs, ...(given ? { opsToken: given } : {}) }));
  provisionVariables('shell', shellId, shellVariables({ gameDomain, packs }));
  const dumps = bucketVars('DUMPS', bucketCreds('dumps'));
  provisionVariables('dump', dumpId, { always: { ROLES: 'dump', DATABASE_URL: '${{postgres.DATABASE_URL}}', ...dumps.always }, once: { DUMP_BUDGET_BYTES_PER_DAY: '1500000000', ...dumps.once } });
  allowPages();
  console.log(`page: https://${shellDomain}\ngame: https://${gameDomain}`);
}

/** The packs bucket's CORS rule: the pages of every domain the shell answers on, and nothing else. */
function allowPages() {
  const origins = domainsOf('shell', services().shell ?? null).map((d) => `https://${d}`);
  change(`packs bucket: readable from pages of ${origins.join(', ')}`, () => {
    const c = bucketVars('PACKS', bucketCreds('packs'));
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'tools/pack/cli.ts', 'cors', `--origins=${origins.join(',')}`], { cwd: REPO, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...c.always, ...c.once } });
    if (r.status !== 0) throw new Error(`the bucket's CORS rule was not set: ${r.stderr.trim()}`);
  });
}

/** The three latest deployments of a service, the newest first. */
function deployments(serviceId) {
  const d = gql(
    'query($s:String!,$e:String!){ deployments(first:3, input:{serviceId:$s, environmentId:$e}){ edges{ node{ id status createdAt } } } }',
    { s: serviceId, e: ENVIRONMENT },
  );
  return d.deployments.edges.map((e) => e.node);
}

const RUNS = new Set(['SUCCESS', 'SLEEPING']);
const ENDED = new Set(['FAILED', 'CRASHED', 'REMOVING', 'REMOVED', 'SKIPPED']);

/**
 * Wait for the deployment `latest` names that is none of `before`: its id once it runs. Throws when it failed to build,
 * never became healthy or fell over, and when it is still under way after `limitMs`.
 */
export async function untilRunning({ service, latest, before, limitMs = 30 * 60_000, everyMs = 5000 }) {
  const t0 = Date.now();
  for (let said = ''; ; await new Promise((r) => setTimeout(r, everyMs))) {
    let d;
    let status = 'not listed yet';
    try {
      d = latest().find((x) => !before.includes(x.id));
      if (d) status = d.status;
    } catch {
      status = 'Railway does not answer';
    }
    if (status !== said) console.log(`${service}: ${(said = status)} after ${Math.round((Date.now() - t0) / 1000)} s`);
    if (RUNS.has(status)) return d.id;
    const logs = d ? `: railway logs --service ${service} --lines 200 ${d.id} (with --build: the build's)` : '';
    if (ENDED.has(status)) throw new Error(`${service}: THIS DEPLOYMENT DOES NOT RUN (${status}); one that ran before it still does. Its log${logs}`);
    if (Date.now() - t0 > limitMs) throw new Error(`${service}: ${status} after ${Math.round(limitMs / 60_000)} minutes. Its log${logs}`);
  }
}

/** Upload a clean export of a commit (tracked files only), build it as `service` and wait until it runs. */
async function deploy(service, ref = 'HEAD') {
  const ids = services();
  if (!ids[service]) throw new Error(`deploy <service> [<commit>]: "${service ?? ''}" is none of ${Object.keys(ids).join(', ')}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-export-'));
  const commit = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: REPO, encoding: 'utf8' }).stdout.trim();
  if (!commit) throw new Error(`deploy: no commit ${ref}`);
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  const tar = path.join(src, 'export.tar');
  const a = spawnSync('git', ['archive', '--format=tar', '-o', tar, commit], { cwd: REPO, encoding: 'utf8' });
  if (a.status !== 0) throw new Error(a.stderr);
  // A relative archive name inside the target: GNU tar reads "C:..." as a remote host.
  const x = spawnSync('tar', ['-xf', 'export.tar'], { cwd: src, encoding: 'utf8' });
  if (x.status !== 0) throw new Error(x.stderr);
  fs.rmSync(tar);
  setVars(ids[service], { RAILWAY_DOCKERFILE_PATH: 'deploy/Dockerfile', COMMIT: commit });
  const before = deployments(ids[service]).map((d) => d.id);
  const t0 = Date.now();
  // Run from inside the export: the CLI resolves its upload root from the working directory.
  const out = rw(['up', '--service', service, '--environment', 'production', '--project', PROJECT, '--detach', '--no-gitignore'], undefined, src);
  console.log(out.trim());
  fs.rmSync(dir, { recursive: true, force: true });
  const id = await untilRunning({ service, before, latest: () => deployments(ids[service]) });
  console.log(JSON.stringify({ service, commit, deployment: id, tookS: Math.round((Date.now() - t0) / 1000) }));
  return id;
}

/**
 * A one-off operator job inside the private network: a temporary service `ops` (no cron, restart Never) runs
 * ROLES=<role> once from a clean export with the database URL as a reference variable, then is deleted.
 */
async function opsJob(role, subject) {
  if (role === 'wipe' && !subject) throw new Error('ops wipe <schema>: say which lobby is dropped (production\'s is "lobby")');
  const id = ensureService('ops');
  update('ops', id, { multiRegionConfig: { [REGION]: { numReplicas: 1 } }, dockerfilePath: 'deploy/Dockerfile', restartPolicyType: 'NEVER' });
  // (The service is deleted afterwards, so nothing stays at the benchmark's size.)
  const bench = role === 'derating';
  limits('ops', id, bench ? 8 : 1, bench ? 8 : 0.5);
  const gameDomain = domainsOf('game', services().game)[0];
  const dumps = role === 'restore' ? bucketVars('DUMPS', bucketCreds('dumps')) : null;
  setVars(id, { ROLES: role, DATABASE_URL: '${{postgres.DATABASE_URL}}', ...(bench ? { BENCH_PACK_LIST: `https://${gameDomain}/packs.json`, BENCH_DEFS_DIR: '/app/client/defs', BENCH_WORKERS: '1,2,4,8', BENCH_SECONDS: '30', BENCH_IDLE_S: '20' } : {}), ...(role === 'wipe' ? { WIPE: subject } : {}), ...(dumps ? { ...dumps.always, ...dumps.once, RESTORE_KEY: subject ?? '' } : {}) });
  const deployment = await deploy('ops');
  console.log(`ops: ROLES=${role} has started. Read how it ended: railway logs --service ops --lines 100 ${deployment}\nthen: node deploy/railway/provision.mjs ops-delete`);
}

function opsDelete() {
  const id = services().ops;
  if (!id) return console.log('ops: no such service');
  gql(`mutation($s:String!){ serviceDelete(id:$s) }`, { s: id });
  console.log(`ops: service ${id} deleted`);
}

/**
 * The credentials, sealed (irreversible): a sealed value reaches builds and deployments but never the UI, the API or the
 * CLI again. The operator's token is not among them: an operator has to be able to read it.
 */
const SEALED = { game: ['PACKS_SECRET_ACCESS_KEY'], shell: ['PACKS_SECRET_ACCESS_KEY'], dump: ['DUMPS_SECRET_ACCESS_KEY'], postgres: ['POSTGRES_PASSWORD'] };

/** Which secret variables are sealed (names only). */
export function sealState() {
  const ids = services();
  const byId = Object.fromEntries(Object.entries(ids).map(([n, id]) => [id, n]));
  return variableNames()
    .filter((n) => /SECRET|PASSWORD|TOKEN/.test(n.name))
    .map((n) => ({ service: byId[n.serviceId] ?? n.serviceId, name: n.name, sealed: n.isSealed }));
}

function seal(only) {
  const ids = services();
  const patch = {};
  for (const [svc, names] of Object.entries(SEALED)) {
    if (only && !only.split(',').includes(svc)) continue;
    patch[ids[svc]] = { variables: Object.fromEntries(names.map((n) => [n, { isSealed: true }])) };
  }
  gql('mutation($e:String!,$p:EnvironmentConfig!){ environmentPatchCommit(environmentId:$e, patch:$p, skipDeploys:true, commitMessage:"seal secret variables") }', { e: ENVIRONMENT, p: { services: patch } });
  for (const v of sealState()) console.log(`${v.service.padEnd(9)} ${v.name.padEnd(28)} ${v.sealed ? 'sealed' : 'NOT sealed'}`);
}

function deployStatus(service) {
  const ids = services();
  if (!ids[service]) throw new Error(`no service ${service}`);
  for (const d of deployments(ids[service])) console.log(JSON.stringify(d));
}

// Run as a program; imported (deploy/railway/rotate-dumps.mjs, the tests), it only lends its helpers.
const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const [cmd, arg, ref] = isMain ? process.argv.slice(2).filter((a) => a !== '--dry-run') : ['(imported)'];
if (isMain && DRY && cmd !== 'services' && cmd !== 'cors') {
  console.error('--dry-run is of "services" and "cors" only');
  process.exit(2);
}
const refused = (e) => {
  console.error(e.message);
  process.exit(1);
};
if (!isMain) {
  // nothing to run
} else if (cmd === 'ops') await opsJob(arg ?? 'pgsettings', ref).catch(refused);
else if (cmd === 'ops-delete') opsDelete();
else if (cmd === 'services') provisionServices();
else if (cmd === 'cors') allowPages();
else if (cmd === 'deploy') await deploy(arg, ref).catch(refused);
else if (cmd === 'status') deployStatus(arg);
else if (cmd === 'seal') seal(arg);
else if (cmd === 'seal-state') for (const v of sealState()) console.log(`${v.service.padEnd(9)} ${v.name.padEnd(28)} ${v.sealed ? 'sealed' : 'NOT sealed'}`);
else if (cmd === 'ids') console.log(JSON.stringify({ project: PROJECT, environment: ENVIRONMENT, services: services() }));
else {
  console.error('usage: node deploy/railway/provision.mjs services [--dry-run] | cors [--dry-run] | deploy <service> [<commit>] | status <service> | ids | ops <role> [<subject>] | ops-delete | seal | seal-state');
  process.exit(2);
}

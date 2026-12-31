#!/usr/bin/env node
/**
 * The checks of a commit on GitHub's machines instead of this one:
 *
 *   node tools/dev/remote.mjs                                 `npm run check` for HEAD, about four minutes
 *   node tools/dev/remote.mjs --suite=slow [<commit>]         the slow tests, an hour or two
 *   node tools/dev/remote.mjs --files=<a.test.ts>,<b.test.ts> [<commit>]
 *
 * HEAD is that of the worktree this file lies in, wherever the caller stands.
 *
 * Prints what failed, with its message, and which tests did not run there (no planet data, no graphics, limits of speed); exits 0 when
 * all passed, 1 when not, 2 when there was no run. The commit goes up as the branch check/<sha>, deleted afterwards.
 *
 * THE REPOSITORY IS PUBLIC: what is pushed is published for good, whatever is deleted later. So everything the push would
 * add, each version of each file and its name, is searched for secrets first.
 *
 * Whoever asks for the same tests of the same commit gets the same run, also one that has ended; `--again` starts another.
 * The mission and the suites that need a stack or a browser cannot run there at all, and are refused.
 * A caller that is stopped leaves its run going; the same command finds it again.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot } from './mainCheckout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = '.github/workflows/ci.yml';
/** Held by whoever looks for, starts or tidies up a run. A port and not a file: it is free again when its holder dies. */
const LOCK_PORT = 47199;
const LOCK_WAIT_MS = 5 * 60_000;
/** All callers of the machine share one hourly allowance of requests. */
const POLL_MS = 20_000;
const POLL_FAILURES = 15;
const SHOWN_FAILURES = 25;
const SHOWN_LOG_LINES = 40;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => console.log(`remote: ${text}`);

function refuse(message) {
  console.error(`remote: ${message}\nremote: nothing was started`);
  process.exit(2);
}

/** Nothing that names an account or lets one in reaches the output. */
const safe = (text) => text.replace(/https?:\/\/(?!127\.|localhost)\S+/g, '<address>').replace(/\b(gh[pousr]|github_pat)_\w+/g, '<token>').trim();

function call(command, args, input) {
  const res = spawnSync(command, args, { cwd: repoRoot, encoding: 'utf8', input, maxBuffer: 1 << 28, windowsHide: true });
  return { ok: res.status === 0, out: res.stdout ?? '', err: safe(res.stderr || res.error?.message || '') };
}

function must(command, args, input) {
  const res = call(command, args, input);
  if (!res.ok) throw new Error(`${command} ${args[0]} failed: ${res.err}`);
  return res.out;
}

const git = (...args) => must('git', args).trim();
const api = (where, ...args) => JSON.parse(must('gh', ['api', `repos/{owner}/{repo}/actions/${where}`, ...args]));

async function alone(work) {
  const listen = () =>
    new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(null)).listen({ port: LOCK_PORT, host: '127.0.0.1', exclusive: true }, () => resolve(server));
    });
  const until = Date.now() + LOCK_WAIT_MS;
  let server;
  while (!(server = await listen())) {
    if (Date.now() > until) throw new Error(`port ${LOCK_PORT}, which stands for "one caller at a time", stays taken`);
    await sleep(500);
  }
  try {
    return await work();
  } finally {
    server.close();
  }
}

// --- what is asked -----------------------------------------------------------------------------------------------

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const unknown = args.filter((a) => a.startsWith('--') && a !== '--again' && !/^--(suite|files)=./.test(a));
const named = args.filter((a) => !a.startsWith('--'));
if (unknown.length > 0 || named.length > 1) refuse(`usage: node tools/dev/remote.mjs [--suite=fast|slow] [--files=a.test.ts,b.test.ts] [--again] [<commit>]`);
const files = (option('files') ?? '').split(/[\s,]+/).filter(Boolean).map((f) => f.replaceAll('\\', '/')).sort();
const suite = files.length > 0 ? 'files' : (option('suite') ?? 'fast');
if (files.length > 0 && option('suite')) refuse('--suite or --files, not both');
const NO_PLANETS = 'every mission test flies over the baked planets, which GitHub does not have. Here: node tools/dev/heavy.mjs --class=cpu -- npm run test:mission';
if (suite === 'mission' || files.some((f) => f.startsWith('tests/mission/'))) refuse(NO_PLANETS);
if (!['fast', 'slow', 'files'].includes(suite)) refuse(`no suite ${suite}`);

const status = call('git', ['status', '--porcelain']);
if (!status.ok) refuse(status.err);
const dirty = status.out.trimEnd();
if (dirty !== '') refuse(`uncommitted work would not be tested; commit it first:\n${dirty.split('\n').slice(0, 10).join('\n')}`);
const rev = call('git', ['rev-parse', '--verify', '-q', `${named[0] ?? 'HEAD'}^{commit}`]);
if (!rev.ok) refuse(`${named[0]} names no commit`);
const sha = rev.out.trim();
const short = sha.slice(0, 12);
const branch = `check/${short}`;

const inCommit = (file) => call('git', ['cat-file', '-e', `${sha}:${file}`]).ok;
if (!/^ {6}key:$/m.test(call('git', ['show', `${sha}:${WORKFLOW}`]).out)) refuse(`the workflow of ${short} cannot be started from here; merge a newer base into it`);
for (const f of files) {
  if (!/^[\w./-]+\.test\.ts$/.test(f) || !inCommit(f)) refuse(`${f} is no test file of ${short}`);
  if (f.startsWith('tests/net/server/')) refuse(`${f} needs the local stack: npm run stack -- -- npm run test:net -- ${f}`);
}

const key = files.length > 0 ? `${short}-${createHash('sha256').update(files.join(' ')).digest('hex').slice(0, 10)}` : short;
const title = `check ${suite} ${key}`;

// --- the run -----------------------------------------------------------------------------------------------------

const runsOfCommit = () => api(`runs?head_sha=${sha}&event=workflow_dispatch&per_page=100`).workflow_runs;
const over = (run) => run.status === 'completed';

async function start() {
  must('git', ['push', 'origin', `${sha}:refs/heads/${branch}`]);
  const before = new Set(runsOfCommit().map((r) => r.id));
  const request = { ref: branch, inputs: { suite, files: files.join(' '), key } };
  // GitHub may take a moment to know a branch it has just been given.
  for (let tries = 0; ; tries++) {
    const res = call('gh', ['api', '-X', 'POST', `repos/{owner}/{repo}/actions/workflows/${path.basename(WORKFLOW)}/dispatches`, '--input', '-'], JSON.stringify(request));
    if (res.ok) break;
    if (tries === 4) throw new Error(`the run was not accepted: ${res.err}`);
    await sleep(2000);
  }
  // The next caller must be able to find it, so the lock is held until it is listed.
  for (let tries = 0; tries < 40; tries++) {
    const run = runsOfCommit().find((r) => r.display_title === title && !before.has(r.id));
    if (run) return run;
    await sleep(2000);
  }
  throw new Error('the run was accepted but is not listed');
}

/** The branch goes when no run of the commit needs it any more; it is not touched if it stands on anything else. */
function removeBranch() {
  if (git('ls-remote', 'origin', `refs/heads/${branch}`) === '') return;
  if (runsOfCommit().some((r) => r.head_branch === branch && !over(r))) return;
  const res = call('git', ['push', `--force-with-lease=refs/heads/${branch}:${sha}`, 'origin', `:refs/heads/${branch}`]);
  if (!res.ok) say(`${branch} is still there: ${res.err}`);
}

async function wait(id) {
  for (let failures = 0; ; ) {
    try {
      const run = api(`runs/${id}`);
      if (over(run)) return run;
      failures = 0;
    } catch (e) {
      if (++failures === POLL_FAILURES) throw e;
    }
    await sleep(POLL_MS);
  }
}

// --- what came of it ---------------------------------------------------------------------------------------------

function reports(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-check-'));
  try {
    const got = call('gh', ['run', 'download', String(id), '--dir', dir, '--pattern', 'tests-*']);
    if (!got.ok) say(`the reports of the tests could not be fetched: ${got.err}`);
    return fs
      .readdirSync(dir, { recursive: true })
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const indent = (text) => text.split('\n').map((l) => `    ${l}`).join('\n');
const minutes = (from, to) => `${((new Date(to) - new Date(from)) / 60_000).toFixed(1)} min`;

/** The end of what a job wrote, without the time stamp of each line. */
function logOf(id, job) {
  const log = call('gh', ['run', 'view', String(id), '--job', String(job), '--log-failed']);
  const lines = safe(log.out).split('\n').map((l) => l.split('\t').at(-1).replace(/^\S+Z /, '').replace(/\u001b\[[0-9;]*m/g, ''));
  return lines.slice(-SHOWN_LOG_LINES).join('\n');
}

function tell(run) {
  const jobs = api(`runs/${run.id}/jobs?per_page=100`).jobs;
  const told = reports(run.id);
  const failed = told.flatMap((r) => r.failed);
  const skipped = Map.groupBy(told.flatMap((r) => r.skipped), (s) => s.file);
  for (const f of failed.slice(0, SHOWN_FAILURES)) console.log(`FAILED ${f.file} > ${f.name}\n${indent(safe(f.message))}`);
  if (failed.length > SHOWN_FAILURES) console.log(`... and ${failed.length - SHOWN_FAILURES} more:\n${[...new Set(failed.slice(SHOWN_FAILURES).map((f) => `    ${f.file}`))].join('\n')}`);
  for (const f of told.filter((r) => !r.done).flatMap((r) => r.running)) console.log(`STOPPED BEFORE ITS END ${f}`);
  for (const j of jobs.filter((j) => !['success', 'skipped'].includes(j.conclusion) && !j.name.startsWith('checks'))) {
    // (What a failed test says stands above; a job without one says it in its log.)
    if (j.conclusion === 'cancelled' || (j.name.startsWith('tests') && failed.length > 0)) console.log(`job "${j.name}": ${j.conclusion}`);
    else console.log(`job "${j.name}": ${j.conclusion}, and the end of its log:\n${indent(logOf(run.id, j.id))}`);
  }
  if (failed.length > 0) console.log('A test that failed over a time in real milliseconds, or in the last digits of a number recorded on Windows, may fail there alone: run its file here before you believe it.');
  if (skipped.size > 0) {
    console.log(`NOT RUN there, so neither passed nor failed (no planet data, no graphics, a limit of speed, or a switch of their own):`);
    for (const [file, list] of skipped) console.log(`    ${file}: ${list.length}`);
  }
  const count = (of) => told.reduce((n, r) => n + of(r), 0);
  const tests = told.length > 0 ? `; tests: ${count((r) => r.passed)} passed, ${failed.length} failed, ${count((r) => r.skipped.length)} not run` : '';
  say(`${title}: ${run.conclusion === 'success' ? 'PASSED' : `NOT PASSED (${run.conclusion})`} in ${minutes(run.run_started_at, run.updated_at)}${tests}`);
  return run.conclusion === 'success';
}

// -----------------------------------------------------------------------------------------------------------------

for (const scan of ['check-secrets.mjs', '../../deploy/ci/secret-patterns.mjs']) {
  const res = call(process.execPath, [path.join(here, scan), `--unpublished=${sha}`]);
  if (!res.ok) refuse(`${short} must not be published:\n${res.err}`);
  say(res.out.trim());
}
say(`${short} ${git('log', '-1', '--format=%s', sha)} (${named[0] ?? `HEAD of ${git('branch', '--show-current') || 'no branch'} in ${path.basename(repoRoot)}`})`);

let run = null;
try {
  run = await alone(async () => {
    const same = runsOfCommit().filter((r) => r.display_title === title);
    const going = same.find((r) => !over(r));
    if (going) return say(`joining run ${going.id}, which is under way`), going;
    const ended = same.find((r) => ['success', 'failure'].includes(r.conclusion));
    if (ended && !args.includes('--again')) return say(`this commit has been through it: run ${ended.id} (--again for another)`), ended;
    const started = await start();
    return say(`run ${started.id} started (gh run view ${started.id})`), started;
  });
  const ended = await wait(run.id);
  process.exitCode = tell(ended) ? 0 : 1;
  await alone(removeBranch);
} catch (e) {
  console.error(`remote: ${safe(e.message)}`);
  process.exitCode ??= run ? 1 : 2;
  if (!run) {
    // (It may have failed after the push.)
    await alone(removeBranch).catch((again) => console.error(`remote: ${branch} may still be there: ${safe(again.message)}`));
    console.error('remote: there is no run to wait for');
  }
}

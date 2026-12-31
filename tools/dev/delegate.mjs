#!/usr/bin/env node
/**
 * Hands a piece of work to a separate Claude Code session (`claude -p`) with a worktree, a branch and rules of its own.
 *
 *   node tools/dev/delegate.mjs run <name> --brief=<file> [--from=<commit>]   blocks until the session ends, then prints its report
 *   node tools/dev/delegate.mjs resume <name> [<text>] [--message=<file>]     answers a session that has ended; it goes on
 *   node tools/dev/delegate.mjs say <name> <text>                             a note the session reads at its next stage
 *   node tools/dev/delegate.mjs status [<name>]                               who works on what, and what they changed
 *   node tools/dev/delegate.mjs recall <words> [--owner] [--all]              what was said about it in every session of the project
 *   node tools/dev/delegate.mjs report <name>                                 the last report again
 *   node tools/dev/delegate.mjs stop <name>
 *
 * `run` and `resume` take --model=opus, --effort=ultracode (effort xhigh, with workflows), --agents=5 (how many a workflow
 * runs at once) and --login=<directory> (the CLAUDE_CONFIG_DIR of another account; without it the machine's usual login, also
 * when the caller runs on another one).
 *
 * The brief is Markdown. A line `Owns: <glob>, <glob>` in it names the files the session may change; `status` and the report
 * list what was changed outside of them. `delegate/common.md` goes before every brief: how to share this machine and what
 * never to touch. The session commits on its branch `wt/<name>` and nowhere else. Merging is the caller's part.
 *
 * A new session does not know what the caller knows, and settles for the first thing that looks better. Two things work
 * against that: `recall` gives it the memory of all sessions before it, and it ends its first stretch with findings and a
 * plan, which the caller corrects with `resume` before anything is built.
 *
 * State and logs lie in the main checkout's out/delegate/<name>/.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { mainCheckout } from './mainCheckout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const main = mainCheckout();
const home = path.join(main, 'out', 'delegate');
const [action, name, ...rest] = process.argv.slice(2);
const flags = new Map(rest.filter((a) => a.startsWith('--')).map((a) => [a.slice(2).split('=')[0], a.split('=').slice(1).join('=')]));
const text = rest.filter((a) => !a.startsWith('--')).join(' ');
/** The end of a log is enough for its last words; the whole of it can be hundreds of megabytes. */
const TAIL_BYTES = 2 * 1024 * 1024;

function fail(message) {
  console.error(`delegate: ${message}`);
  process.exit(1);
}

const dirOf = (n) => path.join(home, n);
const treeOf = (n) => path.join(main, 'out', 'wt', n);
const inboxOf = (n) => path.join(treeOf(n), 'out', 'inbox.md');

function readState(n) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dirOf(n), 'state.json'), 'utf8'));
  } catch {
    return null;
  }
}

function writeState(n, state) {
  fs.writeFileSync(path.join(dirOf(n), 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

function need(n) {
  if (!n || !/^[a-z0-9][a-z0-9-]*$/.test(n)) fail('a name of small letters, digits and dashes is needed');
  return n;
}

function known(n) {
  return readState(need(n)) ?? fail(`nothing is known of "${n}"`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** The session goes on when only this wrapper is killed. */
// (A number from before the machine last started belongs to another program by now.)
const thisStart = (at) => at > Date.now() - os.uptime() * 1000;
const working = (state) => state.endedAt === undefined && thisStart(state.workingSince ?? state.startedAt) && (alive(state.pid) || alive(state.child));

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return res.status === 0 ? res.stdout.trim() : '';
}

function events(n) {
  const file = path.join(dirOf(n), 'log.jsonl');
  if (!fs.existsSync(file)) return [];
  const { size } = fs.statSync(file);
  const from = Math.max(0, size - TAIL_BYTES);
  const buffer = Buffer.alloc(size - from);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, buffer, 0, buffer.length, from);
  fs.closeSync(fd);
  return buffer.toString('utf8').split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** What the session changed since its branch began, committed or not, and which of it is not its own. */
function changes(n, state) {
  const tree = treeOf(n);
  // (What came in by a merge of the branch it started from is not the session's own.)
  const own = ['log', '--no-merges', 'HEAD', '--not', state.from, ...(state.base ? [state.base] : [])];
  const committed = git([...own, '--name-only', '--format='], tree).split('\n');
  const loose = git(['status', '--short', '--untracked-files=all'], tree).split('\n').map((l) => l.trim().replace(/^\S+\s+/, ''));
  const files = [...new Set([...committed, ...loose])].filter(Boolean);
  const mine = (f) => state.owns.some((glob) => path.posix.matchesGlob(f, glob));
  return {
    commits: git([...own, '--oneline'], tree).split('\n').filter(Boolean),
    files,
    outside: state.owns.length ? files.filter((f) => !mine(f)) : [],
  };
}

function show(n, whole) {
  const state = known(n);
  const seen = events(n);
  const { commits, files, outside } = changes(n, state);
  const words = seen.filter((e) => e.type === 'assistant' && !e.parent_tool_use_id).flatMap((e) => e.message.content.filter((c) => c.type === 'text').map((c) => c.text)).at(-1) ?? '';
  const result = seen.filter((e) => e.type === 'result').at(-1);
  const limit = seen.filter((e) => e.type === 'rate_limit_event').at(-1)?.rate_limit_info;
  const log = path.join(dirOf(n), 'log.jsonl');
  const quiet = fs.existsSync(log) ? Math.round((Date.now() - fs.statSync(log).mtimeMs) / 60_000) : 0;
  const hours = ((state.endedAt ?? Date.now()) - state.startedAt) / 3_600_000;
  const how = working(state) ? `at work, last heard ${quiet} min ago` : state.endedAt === undefined ? 'GONE without an end: resume it' : state.failed ? 'ended with an error' : 'ended';
  console.log(`${n}: ${how}; ${hours.toFixed(1)} h; ${commits.length} commits, ${files.length} files on wt/${n}`);
  if (outside.length) console.log(`  not its own: ${outside.slice(0, whole ? undefined : 6).join(', ')}${!whole && outside.length > 6 ? ` and ${outside.length - 6} more` : ''}`);
  if (limit) console.log(`  account: ${limit.status}${Object.entries(limit.unifiedWindows ?? {}).map(([k, w]) => `, ${k} ${Math.round(w.utilization * 100)} %`).join('')}`);
  if (whole) {
    for (const line of commits) console.log(`  ${line}`);
    if (result?.permission_denials?.length) console.log(`  ${result.permission_denials.length} actions were denied`);
    console.log(`\n${result?.result || words}`);
  } else if (words) console.log(`  ${words.replace(/\s+/g, ' ').slice(0, 300)}`);
}

/** Runs one stretch of a session and waits for its end. */
function work(n, state, prompt, sessionArgs) {
  // The caller may be a Claude session itself: nothing of its account, its settings or its limits goes on to this one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
  Object.assign(env, {
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0', // a workflow outlives the ten minutes a print session waits by itself
    CLAUDE_CODE_RETRY_WATCHDOG: '1', // waits for the account's limit to be lifted instead of ending
    CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: String(state.agents),
    ...(state.login ? { CLAUDE_CONFIG_DIR: state.login } : {}),
  });
  const args = ['-p', ...sessionArgs, '--name', `delegate ${n}`, '--model', state.model, '--effort', state.effort,
    '--permission-mode', 'auto', '--permission-prompts', 'none', '--settings', '{"workflowSizeGuideline":"large"}', '--output-format', 'stream-json', '--verbose'];
  const log = fs.openSync(path.join(dirOf(n), 'log.jsonl'), 'a');
  const errors = fs.openSync(path.join(dirOf(n), 'errors.log'), 'a');
  const child = spawn('claude', args, { cwd: treeOf(n), env, windowsHide: true, stdio: ['pipe', log, errors] });
  child.on('error', (e) => fail(`claude did not start: ${e.message}`));
  child.stdin.end(prompt);
  writeState(n, { ...state, pid: process.pid, child: child.pid, workingSince: Date.now(), endedAt: undefined, failed: undefined });
  child.on('exit', (code) => {
    const result = events(n).filter((e) => e.type === 'result').at(-1);
    const failed = code !== 0 || !result || result.is_error === true;
    writeState(n, { ...readState(n), endedAt: Date.now(), failed });
    show(n, true);
    if (code !== 0) console.log(fs.readFileSync(path.join(dirOf(n), 'errors.log'), 'utf8').slice(-1500));
    process.exit(failed ? 1 : 0);
  });
}

/** The records of every session held in the main checkout or a worktree, under any login of this machine, and what their agents reported. */
function records() {
  const slug = main.replace(/[^A-Za-z0-9]/g, '-');
  const logins = fs.readdirSync(os.homedir()).filter((d) => d.startsWith('.claude')).map((d) => path.join(os.homedir(), d, 'projects')).filter((d) => fs.existsSync(d));
  const projects = logins.flatMap((d) => fs.readdirSync(d).filter((p) => p === slug || p.startsWith(`${slug}-out-wt-`)).map((p) => path.join(d, p)));
  return projects.flatMap((d) =>
    fs.readdirSync(d, { recursive: true }).filter((f) => !f.includes(path.sep) ? f.endsWith('.jsonl') : path.basename(f) === 'journal.jsonl').map((f) => path.join(d, f)));
}

/** What was said in one line of a record: by the owner, by the lead, in a summary or by an agent. Never what a tool printed. */
function said(entry) {
  if (entry.type === 'result' && entry.result !== undefined) return [{ who: 'agent', words: typeof entry.result === 'string' ? entry.result : JSON.stringify(entry.result) }];
  // A message the owner sent while the lead was at work is kept as a queue entry only.
  if (entry.type === 'queue-operation' && typeof entry.content === 'string' && !entry.content.trim().startsWith('<')) return [{ who: 'owner', words: entry.content }];
  if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.isMeta || entry.isSidechain) return [];
  const content = entry.message?.content;
  const words = (typeof content === 'string' ? content : (content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')).trim();
  if (!words || words.startsWith('<')) return [];
  return [{ who: entry.type === 'assistant' ? 'lead' : entry.isCompactSummary || words.startsWith('This session is being continued') ? 'summary' : 'owner', words }];
}

async function recall(query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) fail('which words?');
  const found = new Map();
  await Promise.all(records().map(async (file) => {
    const when = fs.statSync(file).mtime.toISOString();
    for await (const line of readline.createInterface({ input: fs.createReadStream(file, { highWaterMark: 1 << 20 }) })) {
      const low = line.toLowerCase();
      if (!terms.every((t) => low.includes(t))) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      for (const { who, words } of said(entry)) {
        const flat = words.replace(/\s+/g, ' ');
        const at = terms.map((t) => flat.toLowerCase().indexOf(t));
        if (at.includes(-1) || (flags.has('owner') && who !== 'owner')) continue;
        const start = Math.max(0, Math.min(...at) - 200);
        found.set(flat.slice(0, 400), { when: entry.timestamp ?? when, who, words: flat.slice(start, start + 900), file });
      }
    }
  }));
  const sorted = [...found.values()].sort((a, b) => (a.when < b.when ? -1 : 1));
  const shown = flags.has('all') ? sorted : sorted.slice(-40);
  for (const f of shown) console.log(`${f.when.slice(0, 16)} ${f.who}: ${f.words}\n`);
  console.log(`${shown.length} of ${sorted.length} passages${shown.length < sorted.length ? ', the newest; --all for the rest, or more words' : ''}`);
}

const choices = (before) => ({
  model: flags.get('model') || before?.model || 'opus',
  effort: flags.get('effort') || before?.effort || 'ultracode',
  agents: Number(flags.get('agents') || before?.agents || 5),
  login: flags.get('login') || before?.login || '',
});

if (action === 'run') {
  need(name);
  if (readState(name)) fail(`"${name}" exists: use resume, or remove ${dirOf(name)}`);
  const briefFile = flags.get('brief');
  if (!briefFile || !fs.existsSync(briefFile)) fail('--brief=<file> is needed');
  const brief = fs.readFileSync(briefFile, 'utf8');
  const owns = [...brief.matchAll(/^Owns:\s*(.+)$/gm)].flatMap((m) => m[1].split(',').map((g) => g.trim().replace(/`/g, '')).filter(Boolean));
  const base = flags.get('from') || git(['branch', '--show-current'], process.cwd());
  const from = git(['rev-parse', base || 'HEAD'], process.cwd()) || fail('no such commit to start from');
  const made = spawnSync(process.execPath, [path.join(here, 'worktree.mjs'), 'add', name, `--from=${from}`], { stdio: 'inherit', windowsHide: true });
  if (made.status !== 0) fail('the worktree was not made');
  fs.mkdirSync(path.join(treeOf(name), 'out'), { recursive: true });
  fs.mkdirSync(dirOf(name), { recursive: true });
  const prompt = `${fs.readFileSync(path.join(here, 'delegate', 'common.md'), 'utf8').replaceAll('{name}', name)}\n${brief}`;
  fs.writeFileSync(path.join(dirOf(name), 'prompt.md'), prompt);
  const session = randomUUID();
  work(name, { ...choices(), session, base, from, owns, startedAt: Date.now() }, prompt, ['--session-id', session]);
} else if (action === 'resume') {
  const state = known(name);
  if (working(state)) fail(`"${name}" is still at work: use say`);
  const message = flags.get('message') ? fs.readFileSync(flags.get('message'), 'utf8') : text;
  work(name, { ...state, ...choices(state) }, message || 'You were interrupted. Look at your branch and at what you had running, and go on to the end of the brief.', ['--resume', state.session]);
} else if (action === 'say') {
  known(name);
  if (!text) fail('what should it be told?');
  fs.appendFileSync(inboxOf(name), `${text}\n\n`);
} else if (action === 'stop') {
  const state = known(name);
  if (!working(state)) fail(`"${name}" is not at work`);
  // What the session started has to end with it: a browser left behind keeps the GPU's slot.
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(state.child), '/T', '/F'], { windowsHide: true });
  else process.kill(state.child, 'SIGTERM');
} else if (action === 'report') {
  show(need(name), true);
} else if (action === 'recall') {
  await recall([name, text].filter((w) => w && !w.startsWith('--')).join(' '));
} else if (action === 'status') {
  const names = name ? [need(name)] : fs.existsSync(home) ? fs.readdirSync(home).filter((n) => readState(n)) : [];
  if (!names.length) console.log('nothing is delegated');
  for (const n of names) show(n, false);
} else {
  fail('use run, resume, say, status, recall, report or stop');
}

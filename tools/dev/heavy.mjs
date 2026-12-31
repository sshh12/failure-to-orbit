#!/usr/bin/env node
/**
 * A gate for heavy commands on one machine: only a few run at once, and none starts while memory is short.
 *
 *   node tools/dev/heavy.mjs --class=cpu  -- npx vitest run tests/unit/client
 *   node tools/dev/heavy.mjs --class=gpu  -- npx playwright test tests/browser/menu --project=functional
 *   node tools/dev/heavy.mjs --status
 *
 * Classes and their slots:
 *   cpu    3  test runs, builds, headless flights (HEAVY_CAP_CPU overrides)
 *   gpu    1  a browser with WebGPU. Always one: two of them can take the graphics driver down
 *   bake   1  data bakes
 *   stack  1  the local stack. The launcher is the wrapped command, so the slot is held for as long as the stack
 *             is up. A command inside it that needs the GPU is wrapped in its own --class=gpu
 *
 * `gpu-shared` and `gpu-quiet` are accepted as other names of `gpu`.
 *
 * A slot is a file with the pids of this wrapper and of its command. It is held while either lives, or anything they
 * started does: killing the wrapper on Windows does not kill what its command started, and a browser left behind still
 * uses the GPU. The slot of a dead holder is reclaimed. Waiters are served in the order they came. The last cpu slot is
 * for quick jobs alone, which pass the long ones (slow, mission and multi-client suites) for it: a type check that takes
 * seconds does not wait for hours of tests.
 *
 * `--urgent` goes before everybody who waits, and stops nobody who runs: for a short look at a live game that is broken.
 *
 * The files lie in the main checkout's out/locks, so that all worktrees share one gate (HEAVY_LOCK_DIR overrides). Beside another job, a job waits for
 * HEAVY_MIN_FREE_GB (16) of free memory, but not longer than HEAVY_MAX_WAIT_MIN (45); alone it starts at once.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mainCheckout } from './mainCheckout.mjs';

const lockDir = process.env.HEAVY_LOCK_DIR ? path.resolve(process.env.HEAVY_LOCK_DIR) : path.join(mainCheckout(), 'out', 'locks');
const CAPS = { cpu: Number(process.env.HEAVY_CAP_CPU ?? 3), gpu: 1, bake: 1, stack: Number(process.env.HEAVY_CAP_STACK ?? 1) };
const ALIASES = { 'gpu-shared': 'gpu', 'gpu-quiet': 'gpu' };
const MIN_FREE_GB = Number(process.env.HEAVY_MIN_FREE_GB ?? 16);
const MAX_WAIT_MIN = Number(process.env.HEAVY_MAX_WAIT_MIN ?? 45);
const GB = 1024 ** 3;
/** A ticket not refreshed for this long belongs to a killed waiter. */
const TICKET_STALE_MS = 30_000;
/** A slot file without readable content is being written, unless it has stood so for this long. */
const UNREADABLE_STALE_MS = 10_000;

function usage(msg) {
  if (msg) console.error(`heavy: ${msg}`);
  console.error('usage: node tools/dev/heavy.mjs --class=cpu|gpu|bake|stack [--label=text] [--urgent] -- <command> [args...]');
  console.error('       node tools/dev/heavy.mjs --status');
  process.exit(2);
}

function alive(pid) {
  if (typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function remove(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone, or another waiter removed it */
  }
}

function readHolder(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Live processes whose parent is one of `parents`: { pid, created (ms, 0 = unknown) }. Empty when the table cannot be read. */
function liveChildrenOf(parents) {
  const windows = process.platform === 'win32';
  const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }';
  const res = windows
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    : spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 20_000 });
  const rows = [];
  for (const line of (res.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), created: Number(m[3] ?? 0) });
  }
  return rows.filter((r) => parents.includes(r.ppid) && r.pid !== r.ppid && r.pid !== process.pid);
}

/** The live pids that hold a slot (its wrapper, its command, or what those left running); empty = the slot is free to reclaim. */
function holdersOf(file, h) {
  // (Taken before the machine last started: the numbers belong to other programs by now.)
  if ((Date.parse(h.since ?? '') || 0) < Date.now() - os.uptime() * 1000) return [];
  const own = [h.pid, h.childPid].filter(alive);
  if (own.length > 0) return own;
  const known = (h.orphans ?? []).filter((p) => typeof p === 'number');
  if (known.some(alive)) return known.filter(alive);
  // The first look takes only processes created while the slot was held: a later process may have reused a dead pid.
  const first = h.deadSeen === undefined;
  const deadSeen = h.deadSeen ?? Date.now();
  const since = Date.parse(h.since ?? '') || 0;
  const found = liveChildrenOf([h.pid, h.childPid, ...known].filter((p) => typeof p === 'number'))
    .filter((r) => !first || r.created === 0 || (r.created >= since - 1000 && r.created <= deadSeen))
    .map((r) => r.pid);
  const now = readHolder(file);
  if (now && now.pid === h.pid && now.since === h.since) {
    try {
      fs.writeFileSync(file, JSON.stringify({ ...now, deadSeen, orphans: [...known, ...found] }));
    } catch {
      /* another waiter is writing the same finding */
    }
  }
  return found;
}

const slotFile = (cls, i) => path.join(lockDir, `heavy-${cls}-${i}.lock`);

/** Take a free slot of the class among those from `first` to before `end`: its file, or null. */
function tryAcquire(cls, label, first, end) {
  for (let i = first; i < end; i++) {
    const file = slotFile(cls, i);
    // The second attempt is for a slot whose dead holder the first one removed.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, label, since: new Date().toISOString() }), { flag: 'wx' });
        return file;
      } catch (e) {
        if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      }
      const holder = readHolder(file);
      if (holder && typeof holder.pid === 'number') {
        if (holdersOf(file, holder).length > 0) break;
      } else {
        const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
        if (age <= UNREADABLE_STALE_MS) break;
      }
      remove(file);
    }
  }
  return null;
}

function status() {
  const lines = [`free ${(os.freemem() / GB).toFixed(1)} GB of ${(os.totalmem() / GB).toFixed(1)} GB; floor ${MIN_FREE_GB} GB`];
  for (const cls of Object.keys(CAPS)) {
    for (let i = 0; i < CAPS[cls]; i++) {
      const h = readHolder(slotFile(cls, i));
      const pids = h ? holdersOf(slotFile(cls, i), h) : [];
      const left = pids.length > 0 && !pids.includes(h.pid) ? ' (its wrapper is gone)' : '';
      lines.push(`${cls}[${i}] ${pids.length > 0 ? `pid ${pids.join(', ')}${left} since ${h.since} ${h.label ?? ''}` : 'free'}`);
    }
  }
  return lines.join('\n');
}

const argv = process.argv.slice(2);
fs.mkdirSync(lockDir, { recursive: true });
if (argv.includes('--status')) {
  console.log(status());
  process.exit(0);
}
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) usage('missing "-- <command>"');
const opts = {};
for (const a of argv.slice(0, sep)) {
  if (a === '--urgent') {
    opts.urgent = true;
    continue;
  }
  const m = /^--(class|label)=(.*)$/.exec(a);
  if (!m) usage(`bad option ${a}`);
  opts[m[1]] = m[2];
}
const cls = ALIASES[opts.class] ?? opts.class;
if (!Object.hasOwn(CAPS, cls ?? '')) usage(`--class must be ${Object.keys(CAPS).join(', ')}`);
const cmd = argv.slice(sep + 1);
const label = opts.label ?? cmd.join(' ').slice(0, 120);

/** Whether a cpu job is one of the suites that run for many minutes. */
const LONG = 'long';
const long = cls === 'cpu' && /slow|mission|test:net|run-net|ascent.record/.test(cmd.join(' '));
/** Slots of the class a long job may take. */
const longSlots = cls === 'cpu' ? Math.max(1, CAPS.cpu - 1) : CAPS[cls];

const t0 = Date.now();
/** An urgent ticket is older than any other by this much, ms. */
const URGENT_MS = 1e12;
const ticketName = `queue-${cls}-${String(opts.urgent ? t0 - URGENT_MS : t0).padStart(15, '0')}-${process.pid}.ticket`;
const ticketFile = path.join(lockDir, ticketName);

/** Whether older waiters of this class are still waiting: 'nobody', 'long' (long jobs alone) or 'quick'. Removes the tickets of dead ones. */
function behind() {
  let who = 'nobody';
  for (const name of fs.readdirSync(lockDir).sort()) {
    const m = /^queue-(.+)-(\d{15})-(\d+)\.ticket$/.exec(name);
    if (!m || m[1] !== cls || name >= ticketName) continue;
    const written = fs.statSync(path.join(lockDir, name), { throwIfNoEntry: false })?.mtimeMs;
    if (written === undefined) continue;
    if (Date.now() - written < TICKET_STALE_MS && alive(Number(m[3]))) {
      let ticket = '';
      try {
        ticket = fs.readFileSync(path.join(lockDir, name), 'utf8');
      } catch {
        /* it has just been served */
      }
      if (!ticket.endsWith(`\n${LONG}`)) return 'quick';
      who = 'long';
    } else remove(path.join(lockDir, name));
  }
  return who;
}

/** The slots this job may take now, as [first, end), or null while it is not its turn. */
function mayTake() {
  const ahead = behind();
  if (ahead === 'nobody') return [0, long ? longSlots : CAPS[cls]];
  return ahead === 'long' && !long && longSlots < CAPS[cls] ? [longSlots, CAPS[cls]] : null;
}

/** Whether a job runs that this one is not a part of. Alone on the machine, waiting would free no memory. */
function besideOthers() {
  return Object.keys(CAPS).some((c) => Array.from({ length: CAPS[c] }, (_, i) => slotFile(c, i)).some((file) => {
    const h = heldAbove.includes(path.basename(file)) ? null : readHolder(file);
    return h !== null && holdersOf(file, h).length > 0;
  }));
}

async function waitForSlot() {
  let lastNote = t0;
  for (;;) {
    fs.writeFileSync(ticketFile, long ? `${label}\n${LONG}` : label);
    const waitedMin = (Date.now() - t0) / 60_000;
    const freeGb = os.freemem() / GB;
    const slots = freeGb >= MIN_FREE_GB || waitedMin >= MAX_WAIT_MIN || !besideOthers() ? mayTake() : null;
    if (slots) {
      const file = tryAcquire(cls, label, ...slots);
      if (file) {
        if (freeGb < MIN_FREE_GB) console.error(`heavy: starting below the memory floor (free ${freeGb.toFixed(1)} GB)`);
        return file;
      }
    }
    if (Date.now() - lastNote > 60_000) {
      lastNote = Date.now();
      console.error(`heavy: waiting for a ${cls} slot (${waitedMin.toFixed(1)} min)\n${status()}`);
    }
    await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500));
  }
}

// A command started inside a job of the same class runs in that job's slot: waiting for another could wait for ever.
const heldAbove = (process.env.HEAVY_HELD_SLOTS ?? '').split(',').filter((n) => n.length > 0);
const nested = heldAbove.some((n) => n.startsWith(`heavy-${cls}-`));
process.on('exit', () => remove(ticketFile));
const lock = nested ? null : await waitForSlot();
remove(ticketFile);

function release() {
  if (lock && readHolder(lock)?.pid === process.pid) remove(lock);
}
process.on('exit', release);

const quoteArg = (a) => (/^[A-Za-z0-9_\-./:=@,+\\*]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);
const env = { ...process.env, HEAVY_GATE: cls, HEAVY_HELD_SLOTS: [...heldAbove, ...(lock ? [path.basename(lock)] : [])].join(',') };
// `node` is started directly, so that the recorded pid is the command itself; .cmd shims need the shell.
const child = /^node(\.exe)?$/i.test(cmd[0])
  ? spawn(process.execPath, cmd.slice(1), { stdio: 'inherit', env })
  : spawn(cmd.map(quoteArg).join(' '), { stdio: 'inherit', shell: true, env });
if (lock && child.pid !== undefined) fs.writeFileSync(lock, JSON.stringify({ ...readHolder(lock), childPid: child.pid }));

for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
  process.on(sig, () => {
    // The whole tree: killing the shell alone would leave the command running.
    if (child.exitCode === null && child.pid !== undefined) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGTERM');
    }
    process.exit(130);
  });
}
child.on('error', (e) => {
  console.error(`heavy: failed to start: ${e.message}`);
  process.exit(127);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

/**
 * The launcher-level checks of the local stack (the brief's THE SLOT): this script starts
 * stacks itself, so it runs OUTSIDE one, with the stack slot free:
 *
 *   npx tsx tests/unit/platform/stack-selftest.ts [--only=a,b]
 *
 * Checks (each prints PASS or FAIL with its numbers; the exit code is the number of failures):
 *   slot       while a stack is up, heavy.mjs --status shows the stack slot held for it
 *   parallel   with room for two more (HEAVY_CAP_STACK) two stacks are up at once on ports of their own, a third waits, each
 *              answers with its own universe, and `down <name>` stops the one it names and leaves the other
 *   wait       a second `npm run stack` waits and does not start a second stack; it starts after the first is down
 *   free       the slot is free the moment the wrapped command has exited and the stack is down
 *   status     `npm run stack -- status` reports resident memory at or under 0.6 GB (Postgres, roles, stand-in)
 *   names      two runs with different STACK_NAME leave separate data directories and share no state
 *   kill       after the launcher is killed, `down` leaves no process and no open port and the slot is reclaimed;
 *              a committed row survives that kill
 *   again      the launcher and its children are killed, and the same name starts again by itself: its Postgres, which
 *              outlives them, does not stand in the way
 *   refuse     a data directory created with other cluster settings (the package's default) is refused
 *   offline    while the stack runs no process of it holds a TCP connection to anything but the loopback
 *              interface (Get-NetTCPConnection of the launcher, the roles, Postgres and their children)
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pgBinaries, type StackState } from '../../../deploy/local/launcher';
import { portOpen } from '../../../deploy/local/ports';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const lockOf = (name: string): string => path.join(REPO, 'data', 'stack', name, '.launcher.lock');
const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).split(',').filter(Boolean);
const results: { name: string; ok: boolean; note: string }[] = [];
const report = (name: string, ok: boolean, note: string): void => {
  results.push({ name, ok, note });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${note}`);
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const want = (n: string): boolean => only.length === 0 || only.includes(n);

/** `npm run stack` with a command; returns the process and its collected output. */
function stack(name: string, args: string[], command: string[], slots = 1): { p: ChildProcess; out: () => string; done: Promise<number> } {
  let out = '';
  const p = spawn('npm', ['run', '--silent', 'stack', '--', ...args, '--', ...command], { cwd: REPO, env: { ...process.env, STACK_NAME: name, HEAVY_CAP_STACK: String(slots) }, shell: true, windowsHide: true });
  p.stdout!.on('data', (c: Buffer) => (out += c.toString()));
  p.stderr!.on('data', (c: Buffer) => (out += c.toString()));
  const done = new Promise<number>((r) => p.on('exit', (c) => r(c ?? 1)));
  return { p, out: () => out, done };
}

const stateOf = (name: string): StackState | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'stack', name, 'state.json'), 'utf8')) as StackState;
  } catch {
    return null;
  }
};
const gateStatus = (): string => spawnSync(process.execPath, ['tools/dev/heavy.mjs', '--status'], { cwd: REPO, encoding: 'utf8' }).stdout;
const stackSlotLine = (): string => gateStatus().split(/\r?\n/).find((l) => l.startsWith('stack[0]')) ?? '';
async function waitUp(name: string, sinceMs: number, timeoutMs = 90_000): Promise<StackState> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const s = stateOf(name);
    if (s && s.running && Date.parse(s.startedAt) >= sinceMs && s.urls.page) return s;
    await sleep(250);
  }
  throw new Error(`stack ${name} did not come up`);
}
/**
 * Runs `fn` on a fresh connection, again on a connection reset or refusal for up to 15 s: a stack that has just
 * written its state can still be restarting Postgres for a changed setting (the kill-row race, ECONNRESET).
 */
async function withDb<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      return await fn(c);
    } catch (e) {
      const code = (e as { code?: string }).code ?? '';
      if (Date.now() - t0 > 15_000 || !/ECONNRESET|ECONNREFUSED|57P03|57P01|08006/.test(`${code} ${(e as Error).message}`)) throw e;
      await sleep(500);
    } finally {
      await c.end().catch(() => undefined);
    }
  }
}

/** Remote addresses of the TCP connections the given processes (and their children) hold, loopback excluded. */
function remoteConnections(pids: number[]): string[] {
  const ps = `$roots = @(${pids.join(',')}); $all = New-Object System.Collections.Generic.HashSet[int]; foreach ($r in $roots) { [void]$all.Add($r) }; do { $n = $all.Count; Get-CimInstance Win32_Process | Where-Object { $all.Contains([int]$_.ParentProcessId) } | ForEach-Object { [void]$all.Add([int]$_.ProcessId) } } while ($all.Count -ne $n); Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $all.Contains([int]$_.OwningProcess) -and $_.State -ne 'Listen' -and $_.RemoteAddress -notmatch '^(127\\.|::1$|0\\.0\\.0\\.0$|::$)' } | ForEach-Object { "$($_.OwningProcess) $($_.RemoteAddress):$($_.RemotePort)" }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

const HOLD = (s: number): string[] => ['node', '-e', `"setTimeout(()=>{},${s * 1000})"`];
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function main(): Promise<void> {
  if (only.join() !== 'parallel' && stackSlotLine() !== 'stack[0] free') throw new Error(`the stack slot is not free (${stackSlotLine()}): run this when no stack is up`);

  if (want('slot') || want('wait') || want('free') || want('status')) {
    const t0 = Date.now();
    const a = stack('fto-pd-selftest-a', [], HOLD(25));
    const s = await waitUp('fto-pd-selftest-a', t0 - 1000);
    const line = stackSlotLine();
    report('slot', line.includes('stack[0] pid') && line.includes('fto-pd-selftest-a'), line);
    if (want('status')) {
      const st = spawnSync('npm', ['run', '--silent', 'stack', '--', 'status', 'fto-pd-selftest-a'], { cwd: REPO, encoding: 'utf8', shell: true });
      const j = JSON.parse(st.stdout.trim().split(/\r?\n/).pop()!) as { residentBytes: number; withoutPage: number; postgres: number };
      console.log(st.stdout.trim());
      report('status', j.withoutPage <= 0.6 * 1024 ** 3, `resident ${(j.residentBytes / 1024 ** 2).toFixed(0)} MB in all, ${(j.withoutPage / 1024 ** 2).toFixed(0)} MB without the page server (Postgres ${(j.postgres / 1024 ** 2).toFixed(0)} MB); budget 600 MB`);
    }
    const tb = Date.now();
    const b = stack('fto-pd-selftest-b', [], ['node', '-e', '"0"']);
    await sleep(6000);
    const bState = stateOf('fto-pd-selftest-b');
    const bWaiting = b.p.exitCode === null && (!bState || !bState.running || Date.parse(bState.startedAt) < tb) && !fs.existsSync(lockOf('fto-pd-selftest-b'));
    report('wait', bWaiting, `after 6 s the second launcher is ${b.p.exitCode === null ? 'still waiting' : `exited ${b.p.exitCode}`}; ${s.processes.length} processes of the first stack up`);
    const codeA = await a.done;
    const aDownAt = Date.now();
    const afterA = stackSlotLine();
    const codeB = await b.done;
    const bState2 = stateOf('fto-pd-selftest-b');
    report('free', codeA === 0 && (afterA === 'stack[0] free' || afterA.includes('fto-pd-selftest-b')) && codeB === 0 && !!bState2 && Date.parse(bState2.startedAt) >= aDownAt - 1000, `first stack exited ${codeA}; slot right after: "${afterA}"; the second ran after it (exit ${codeB})`);
    if (want('names')) {
      const aDir = path.join(REPO, 'data', 'stack', 'fto-pd-selftest-a', 'pg');
      const bDir = path.join(REPO, 'data', 'stack', 'fto-pd-selftest-b', 'pg');
      report('names', fs.existsSync(path.join(aDir, 'PG_VERSION')) && fs.existsSync(path.join(bDir, 'PG_VERSION')) && aDir !== bDir, `separate clusters ${path.relative(REPO, aDir)} and ${path.relative(REPO, bDir)}`);
    }
  }

  if (want('parallel')) {
    const [A, B, C] = ['a', 'b', 'c'].map((x) => `fto-pd-selftest-${x}`) as [string, string, string];
    const others = (spawnSync(process.execPath, ['tools/dev/heavy.mjs', '--status'], { cwd: REPO, encoding: 'utf8', env: { ...process.env, HEAVY_CAP_STACK: '8' } }).stdout.match(/^stack\[\d\] pid/gm) ?? []).length;
    const room = others + 2;
    const t0 = Date.now();
    const a = stack(A, ['--fresh'], HOLD(600), room);
    const b = stack(B, ['--fresh'], HOLD(600), room);
    const [sa, sb] = [await waitUp(A, t0 - 1000), await waitUp(B, t0 - 1000)];
    const c = stack(C, [], ['node', '-e', '"0"'], room);
    const ports = [...Object.values(sa.ports), ...Object.values(sb.ports)];
    const own = async (s: StackState): Promise<string> => ((await (await fetch(`http://127.0.0.1:${s.ports.game}/ops.json`, { headers: { 'x-ops-token': s.control!.token } })).json()) as { instance: string }).instance;
    const stranger = (await fetch(`http://127.0.0.1:${sa.ports.game}/ops.json`, { headers: { 'x-ops-token': sb.control!.token } })).status;
    const universes = [await own(sa), await own(sb)];
    await sleep(4000);
    const third = stateOf(C);
    const cWaits = c.p.exitCode === null && !(third && Date.parse(third.startedAt) > t0);
    const d = spawnSync('npm', ['run', '--silent', 'stack', '--', 'down', A], { cwd: REPO, encoding: 'utf8', shell: true });
    await a.done;
    const left = await own(sb).catch(() => null);
    const cCode = await c.done;
    spawnSync('npm', ['run', '--silent', 'stack', '--', 'down', B], { cwd: REPO, encoding: 'utf8', shell: true });
    await b.done;
    const open: number[] = [];
    for (const p of ports) if (await portOpen(p)) open.push(p);
    report('parallel', new Set(ports).size === ports.length && universes[0] !== universes[1] && stranger !== 200 && cWaits && left === universes[1] && cCode === 0 && open.length === 0, `up in ${sa.timings['upMs']!.toFixed(0)} and ${sb.timings['upMs']!.toFixed(0)} ms at ${sa.urls.page} and ${sb.urls.page}; each answered with its own server, and not to the other's token (${stranger}); a third ${cWaits ? 'waited, and ran in the freed slot' : 'DID NOT WAIT'} (exit ${cCode}); ${d.stdout.trim().split(/\r?\n/).pop()}; the other ${left === universes[1] ? 'went on' : 'IS GONE'}; open ports afterwards [${open.join(',')}]`);
  }

  if (want('kill') || want('names')) {
    // A committed row in stack a; then the launcher is killed hard; down cleans up; the row is still there.
    const t0 = Date.now();
    const a = stack('fto-pd-selftest-a', [], HOLD(300));
    const s = await waitUp('fto-pd-selftest-a', t0 - 1000);
    const mark = `selftest-${t0}`;
    await withDb(s.postgres.url, async (c) => {
      await c.query('create table if not exists selftest_marks (mark text primary key)');
      await c.query('insert into selftest_marks values ($1) on conflict do nothing', [mark]);
    });
    const pids = [s.launcherPid, ...s.processes.map((p) => p.pid)];
    spawnSync('taskkill', ['/PID', String(s.launcherPid), '/F'], { stdio: 'ignore' }); // the launcher alone, as a crash would
    await a.done;
    await sleep(1500);
    const orphans = pids.filter((p) => p !== s.launcherPid && alive(p));
    const slotAfterKill = stackSlotLine();
    const d = spawnSync('npm', ['run', '--silent', 'stack', '--', 'down', 'fto-pd-selftest-a'], { cwd: REPO, encoding: 'utf8', shell: true });
    const left = pids.filter(alive);
    const open: number[] = [];
    for (const p of Object.values(s.ports)) if (await portOpen(p)) open.push(p);
    report('kill', left.length === 0 && open.length === 0 && !fs.existsSync(lockOf('fto-pd-selftest-a')) && stackSlotLine() === 'stack[0] free', `${orphans.length} role processes outlived the killed launcher; slot after the kill "${slotAfterKill}"; down: ${d.stdout.trim().split(/\r?\n/).pop()}; left ${left.length} processes, open ports [${open.join(',')}]`);
    // The row survived, and stack b (another name) does not see it.
    const t1 = Date.now();
    const check = stack('fto-pd-selftest-a', [], ['node', '-e', '"0"']);
    const s2 = await waitUp('fto-pd-selftest-a', t1 - 1000);
    const found = await withDb(s2.postgres.url, async (c2) => (await c2.query('select 1 from selftest_marks where mark = $1', [mark])).rowCount);
    await check.done;
    const t2 = Date.now();
    const other = stack('fto-pd-selftest-b', [], ['node', '-e', '"0"']);
    const s3 = await waitUp('fto-pd-selftest-b', t2 - 1000);
    const inB = await withDb(s3.postgres.url, async (c3) => (await c3.query(`select to_regclass('selftest_marks') as t`)).rows[0] as { t: string | null });
    await other.done;
    report('kill-row', found === 1, `the row committed before the launcher was killed is ${found === 1 ? 'there' : 'MISSING'} after down and a new start`);
    report('names-state', inB.t === null, `stack fto-pd-selftest-b ${inB.t === null ? 'has no' : 'HAS the'} table of fto-pd-selftest-a`);
  }

  if (want('again')) {
    const t0 = Date.now();
    const a = stack('fto-pd-selftest-a', [], HOLD(300));
    const s = await waitUp('fto-pd-selftest-a', t0 - 1000);
    spawnSync('taskkill', ['/PID', String(s.launcherPid), '/T', '/F'], { stdio: 'ignore' });
    await a.done;
    const left = await portOpen(s.ports.pg);
    const next = stack('fto-pd-selftest-a', [], ['node', '-e', '"0"']);
    const code = await next.done;
    report('again', left && code === 0, `after the kill Postgres ${left ? 'still held' : 'HAD LEFT'} port ${s.ports.pg}; the next start ran its command (exit ${code})`);
  }

  if (want('refuse')) {
    const dir = path.join(REPO, 'data', 'stack', 'fto-pd-selftest-c', 'pg');
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const { initdb } = await pgBinaries();
    const pw = path.join(path.dirname(dir), 'pw.txt');
    fs.writeFileSync(pw, 'stack-local\n');
    const r = spawnSync(initdb, [`--pgdata=${dir}`, '--auth=scram-sha-256', '--username=postgres', `--pwfile=${pw}`], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`initdb: ${r.stderr}`);
    const x = stack('fto-pd-selftest-c', [], ['node', '-e', '"0"']);
    const code = await x.done;
    report('refuse', code !== 0 && /Refusing to start/.test(x.out()), `exit ${code}: ${(x.out().match(/the cluster in .*?locale provider/) ?? ['(no refusal message)'])[0]}`);
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }

  if (want('offline')) {
    // The network: a stack up and serving (a request through the shell, the mirror and the pack list), then
    // every TCP connection its processes hold is sampled; none may leave the loopback interface.
    const t0 = Date.now();
    const x = stack('fto-pd-selftest-a', [], HOLD(40));
    const s = await waitUp('fto-pd-selftest-a', t0 - 1000);
    const pids = [s.launcherPid, ...s.processes.map((p) => p.pid), ...(s.postgres.postmasterPid ? [s.postgres.postmasterPid] : [])];
    const remote: string[] = [];
    for (let i = 0; i < 5; i++) {
      await fetch(`${s.urls.shell}/endpoints.json`).then((r) => r.arrayBuffer()).catch(() => undefined);
      await fetch(s.urls.packList).then((r) => r.arrayBuffer()).catch(() => undefined);
      remote.push(...remoteConnections(pids));
      await sleep(2000);
    }
    await x.done;
    const uniq = [...new Set(remote)];
    report('offline', uniq.length === 0, `TCP connections off the loopback interface held by the stack's ${pids.length} processes (and children) in 5 samples: ${uniq.length === 0 ? 'none' : uniq.join(', ')}`);
  }

  for (const n of ['fto-pd-selftest-a', 'fto-pd-selftest-b', 'fto-pd-selftest-c']) fs.rmSync(path.join(REPO, 'data', 'stack', n), { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  fs.mkdirSync(path.join(REPO, 'out', 'platform'), { recursive: true });
  fs.writeFileSync(path.join(REPO, 'out', 'platform', 'stack-selftest.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 1));
  process.exit(failed);
}

main().catch((e: unknown) => {
  console.error(`selftest: ${(e as Error).message}`);
  process.exit(99);
});

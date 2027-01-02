#!/usr/bin/env node
/**
 * How long the way into the game takes, over devices and lines, as a table (tests/browser/start/grid.perf.spec.ts says what is measured).
 *
 *   npm run loading                                       all of it: six turns of up to ten minutes, each with a stack of its own
 *   npm run loading -- --lines=home,office --devices=desktop --times=1
 *   npm run loading -- --run=<name>                       keeps what it finds under out/loading/<name> (`run`)
 *   npm run loading -- --run=<name> --table               only prints the table of what is there
 *   npm run loading -- --run=<name> --waterfall="slow 4G, laptop"   every request of that first visit, until the player walks
 *
 * The stack serves the last commit; with STACK_SERVE=worktree in the environment, the working tree. The times of one turn compare well,
 * those of two turns only when nothing else ran beside either: look at `node tools/dev/heavy.mjs --status` first.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LINES = ['slow 4G', '4G', 'home', 'office'];
const DEVICES = ['small phone', 'good phone', 'laptop', 'desktop'];

const opts = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--(lines|devices|times|run|waterfall|table)(?:=(.*))?$/.exec(a);
    if (!m) {
      console.error(`loading: bad option ${a}`);
      process.exit(2);
    }
    return [m[1], m[2] ?? true];
  }),
);
const some = (all, asked) => (typeof asked === 'string' ? asked.split(',').map((x) => x.trim()) : all);
const run = typeof opts.run === 'string' ? opts.run : 'run';
const dir = path.join(repoRoot, 'out', 'loading', run);
const fileOf = (line, device) => path.join(dir, `${line}-${device}.json`.replace(/ /g, '-'));
const found = (line, device) => (fs.existsSync(fileOf(line, device)) ? JSON.parse(fs.readFileSync(fileOf(line, device), 'utf8')) : null);

function table() {
  const s = (m) => m.seconds.toFixed(1);
  const by = (m, v) => (m ? m.seconds.toFixed(0) : m === null ? `over ${Math.floor(v.end.seconds / 10) * 10}` : '-');
  const row = (line, device, r, what, v) =>
    `| ${what === 'first' ? `${device}, ${line}` : ''} | ${what} | ${s(v.title)} | ${s(v.walks)} | ${by(v.whole, v)}${r.draws === 'full' ? `, full renderer ${by(v.best, v)}` : ''} | ${v.title.kilobytes.toFixed(0)}, ${v.title.requests} | ${v.walks.kilobytes.toFixed(0)}, ${v.walks.requests} | ${v.stalls.before} / ${v.stalls.after} |`;
  const rows = LINES.flatMap((line) =>
    DEVICES.flatMap((device) => {
      const r = found(line, device);
      return r ? [row(line, device, r, 'first', r.first), row(line, device, r, 'again', r.again)] : [];
    }),
  );
  return ['| Device, line | Visit | Title, s | Walks, s | Whole picture, s | kB, requests to the title | to walking | Longest stall until walking / until the picture is whole, ms |', '|---|---|---|---|---|---|---|---|', ...rows].join('\n');
}

if (typeof opts.waterfall === 'string') {
  const [line, device] = opts.waterfall.split(',').map((x) => x.trim());
  const r = found(line, device);
  if (!r) throw new Error(`nothing was measured of ${opts.waterfall} in ${dir}`);
  const { files, steps, title, walks } = r.first;
  const width = 60;
  const at = (t) => Math.min(width, Math.round((t / walks.seconds) * width));
  console.log(`title ${title.seconds.toFixed(1)} s, walks ${walks.seconds.toFixed(1)} s`);
  for (const s of steps.filter((s) => s.from < walks.seconds)) console.log(`        ${s.from.toFixed(2).padStart(6)} ${s.to.toFixed(2).padStart(6)} ${s.name}`);
  for (const f of files.sort((a, b) => a.asked - b.asked)) {
    const [a, b, c] = [f.asked, f.first || walks.seconds, f.done || walks.seconds].map(at);
    console.log(`${f.kilobytes.toFixed(1).padStart(7)} ${f.asked.toFixed(2).padStart(6)} ${(f.done ? f.done.toFixed(2) : '-').padStart(6)} ${' '.repeat(a)}${'.'.repeat(b - a)}${'#'.repeat(Math.max(1, c - b))}${' '.repeat(width + 1 - Math.max(b + 1, c))} ${f.url}`);
  }
  process.exit(0);
}

let failed = 0;
if (!opts.table) {
  // (Over a slow line four devices take longer than a turn may.)
  const turns = some(LINES, opts.lines).flatMap((line) => {
    const devices = some(DEVICES, opts.devices);
    const halves = ['home', 'office'].includes(line) ? [devices] : [devices.filter((d) => d.includes('phone')), devices.filter((d) => !d.includes('phone'))];
    return halves.filter((h) => h.length > 0).map((h) => ({ line, devices: h }));
  });
  for (const { line, devices } of turns) {
    const env = { ...process.env, LOADING_LINES: line, LOADING_DEVICES: devices.join(','), LOADING_RUN: run, ...(typeof opts.times === 'string' ? { LOADING_TIMES: opts.times } : {}) };
    const inside = ['node', 'tools/dev/heavy.mjs', '--class=gpu', '--label=loading', '--', 'npx', 'playwright', 'test', 'tests/browser/start/grid.perf.spec.ts', '--project=perf'];
    const { status } = spawnSync(process.execPath, [path.join(repoRoot, 'tools', 'dev', 'stack.mjs'), '--page=build', '--fresh', '--', ...inside], { cwd: repoRoot, env, stdio: 'inherit' });
    if (status !== 0) failed++;
  }
}
const text = table();
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'table.md'), `${text}\n`);
console.log(text);
process.exit(failed > 0 ? 1 : 0);

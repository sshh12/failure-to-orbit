#!/usr/bin/env node
/**
 * Run a command on an export of a commit instead of the working tree, whose uncommitted edits it then cannot see:
 *
 *   node tools/dev/at-head.mjs [--commit=<sha>] -- npx vitest run tests/unit/client
 *
 * The export is `git archive` in out/scratch/at-head/<sha>/tree, with links to the git-ignored data directories.
 * node_modules is found through the parent directories. The local stack builds the client this way.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const split = argv.indexOf('--');
if (split < 0 || split === argv.length - 1) {
  console.error('usage: node tools/dev/at-head.mjs [--commit=<sha>] -- <command> [args...]');
  process.exit(2);
}
const own = argv.slice(0, split);
const command = argv.slice(split + 1);
const wanted = own.find((a) => a.startsWith('--commit='))?.slice('--commit='.length) ?? 'HEAD';

const git = (args, opts = {}) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 30, ...opts });
const rev = git(['rev-parse', '--verify', `${wanted}^{commit}`]);
if (rev.status !== 0) {
  console.error(`at-head: ${wanted} names no commit`);
  process.exit(2);
}
const sha = rev.stdout.trim();
const base = path.join(ROOT, 'out', 'scratch', 'at-head');
const tree = path.join(base, sha.slice(0, 12), 'tree');

/** The git-ignored data directories a suite may read, taken from .gitignore (`data/<name>/`). */
function ignoredDataDirs() {
  const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/);
  return lines.map((l) => /^data\/([A-Za-z0-9_-]+)\/$/.exec(l.trim())?.[1]).filter((n) => n && fs.existsSync(path.join(ROOT, 'data', n)));
}

if (!fs.existsSync(path.join(tree, 'package.json'))) {
  // Exports older than twelve hours go first; a younger one may have a command running in it.
  if (fs.existsSync(base)) {
    const cutoff = Date.now() - 12 * 3600 * 1000;
    const old = fs.readdirSync(base).map((n) => ({ n, t: fs.statSync(path.join(base, n)).mtimeMs })).filter((e) => e.t < cutoff);
    for (const { n } of old) {
      try {
        // The links first, each on its own. If one stays, so does the export: a recursive delete must never meet a
        // link to the real data.
        const data = path.join(base, n, 'tree', 'data');
        const links = fs.existsSync(data) ? fs.readdirSync(data, { withFileTypes: true }).filter((e) => e.isSymbolicLink()) : [];
        for (const l of links) fs.unlinkSync(path.join(data, l.name));
        fs.rmSync(path.join(base, n), { recursive: true, force: true });
      } catch {
        /* a file another process holds: the next export tries again */
      }
    }
  }
  fs.mkdirSync(tree, { recursive: true });
  const tarFile = path.join(base, `${sha.slice(0, 12)}.tar`);
  const archive = git(['archive', '--format=tar', `--output=${tarFile}`, sha]);
  if (archive.status !== 0) {
    console.error(`at-head: git archive failed: ${archive.stderr}`);
    process.exit(2);
  }
  // Relative names from `base`: a GNU tar reads "C:\..." as a remote host.
  const untar = spawnSync('tar', ['-xf', path.basename(tarFile), '-C', `${sha.slice(0, 12)}/tree`], { cwd: base, encoding: 'utf8' });
  fs.rmSync(tarFile, { force: true });
  if (untar.status !== 0) {
    console.error(`at-head: tar failed: ${untar.stderr}`);
    process.exit(2);
  }
  for (const d of ignoredDataDirs()) {
    const link = path.join(tree, 'data', d);
    if (!fs.existsSync(link)) fs.symlinkSync(path.join(ROOT, 'data', d), link, 'junction');
  }
}

const dirty = git(['status', '--porcelain', '--untracked-files=no']).stdout.split('\n').filter((l) => l.trim().length > 0);
const head = git(['rev-parse', 'HEAD']).stdout.trim();
console.log(
  `[at-head] RUNS ON COMMIT ${sha.slice(0, 12)}${sha === head ? ' (HEAD)' : ` (HEAD is ${head.slice(0, 12)})`} in ${path.relative(ROOT, tree)}` +
    (dirty.length > 0 ? `; NOT SEEN: ${dirty.length} tracked file(s) modified in the working tree` : '; the working tree has no modified tracked file'),
);

const run = spawnSync(command[0], command.slice(1), { cwd: tree, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, AT_HEAD_COMMIT: sha } });
process.exit(run.status ?? 1);

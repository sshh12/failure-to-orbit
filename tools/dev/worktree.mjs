#!/usr/bin/env node
/**
 * Worktrees that share the data masters by links, made and removed without harm to them.
 *
 *   node tools/dev/worktree.mjs add <name> [--from=<commit>] [--no-data]    out/wt/<name> on a new branch wt/<name>
 *   node tools/dev/worktree.mjs remove <name> [--force]                     the branch is kept
 *   node tools/dev/worktree.mjs list
 *
 * `git worktree remove` goes through a junction and empties what it points at. Our links point at the only copies of
 * the planets, so every worktree is locked against it, and `remove` takes every link out before git sees the directory.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mainCheckout } from './mainCheckout.mjs';

const MASTERS = ['tiles', 'packs', 'sky'];
const main = mainCheckout();
const [action, name, ...flags] = process.argv.slice(2);

function fail(message) {
  console.error(`worktree: ${message}`);
  process.exit(1);
}

function git(args, cwd = main) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) fail(`git ${args.join(' ')}: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

/** Every link below `dir`, never followed. */
function linksBelow(dir) {
  const links = [];
  const open = [dir];
  while (open.length > 0) {
    const at = open.pop();
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, e.name);
      if (fs.lstatSync(p).isSymbolicLink()) links.push(p);
      else if (e.isDirectory()) open.push(p);
    }
  }
  return links;
}

const masterCounts = () => MASTERS.map((m) => fs.readdirSync(path.join(main, 'data', m)).length).join(' ');

if (action === 'list') {
  console.log(git(['worktree', 'list']).trim());
  process.exit(0);
}
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) fail('usage: worktree.mjs add|remove <name> (small letters, digits, dashes), or list');
const dir = path.join(main, 'out', 'wt', name);

if (action === 'add') {
  if (fs.existsSync(dir)) fail(`${dir} exists`);
  const from = flags.find((f) => f.startsWith('--from='))?.slice(7) ?? 'integrate';
  const branch = `wt/${name}`;
  const exists = spawnSync('git', ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: main, windowsHide: true }).status === 0;
  git(exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', dir, '-b', branch, from]);
  git(['worktree', 'lock', '--reason', 'links into data: use tools/dev/worktree.mjs remove', dir]);
  if (!flags.includes('--no-data')) {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    for (const m of MASTERS) fs.symlinkSync(path.join(main, 'data', m), path.join(dir, 'data', m), 'junction');
  }
  console.log(`${dir}\nbranch ${branch} at ${git(['rev-parse', '--short', 'HEAD'], dir).trim()}`);
} else if (action === 'remove') {
  if (!fs.existsSync(dir)) fail(`${dir} does not exist`);
  if (!flags.includes('--force') && git(['status', '--porcelain'], dir).trim() !== '') fail(`${dir} has uncommitted work; commit it, or --force`);
  const before = masterCounts();
  for (const link of linksBelow(dir)) fs.unlinkSync(link);
  const left = linksBelow(dir);
  if (left.length > 0) fail(`links left, nothing removed: ${left.join(', ')}`);
  git(['worktree', 'unlock', dir]);
  git(['worktree', 'remove', '--force', dir]);
  if (masterCounts() !== before) fail(`THE DATA MASTERS CHANGED: ${before} -> ${masterCounts()}`);
  console.log(`removed ${dir}; branch wt/${name} kept`);
} else {
  fail(`unknown action ${action}`);
}

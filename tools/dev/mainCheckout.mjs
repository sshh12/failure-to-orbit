/** The main checkout's root: what all worktrees share (the .env, the data masters, the gate's locks) lives there. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function mainCheckout() {
  const res = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  const dir = res.status === 0 ? res.stdout.trim() : '';
  return path.basename(dir) === '.git' ? path.dirname(path.resolve(dir)) : repoRoot;
}

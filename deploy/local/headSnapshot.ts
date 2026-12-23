/**
 * WHAT THE STACK'S SERVER PROCESSES RUN IS A SNAPSHOT OF THE LATEST COMMIT, NOT THE WORKING TREE (the lead's
 * order of 2026-12-03, after the browser harness's of 2026-12-02: tests/browser/snapshot.ts has the why at
 * length). A dozen builders save files in one working tree; a server bundle built from it carries whatever the
 * others had saved and not committed at that minute (a slice ran on a half-edited src/universe/messages.ts and
 * a measurement on a fix before its commit). So at every start the launcher exports the commit HEAD names,
 * of the paths the server bundle is built from and the definitions the roles load at run time, into
 * `out/scratch/stack/<stack name>/tree` (git-ignored), builds the bundle THERE and hands the roles that
 * tree's `data/defs`.
 *
 * WHAT IS NOT THE COMMIT'S, and the header says so: the suite's own files and the launcher (they are the
 * runner's, as a browser run's specs are), the page of `--page=dev` (the Vite server of the working tree; the
 * browser harness has its own snapshot) and the baked tiles (`data/tiles`, not tracked).
 *
 * AN EXPORT, NOT A `git worktree`: `git read-tree` into an index file of the run's own and `git checkout-index
 * --prefix` write the commit's files and touch nothing in `.git`. NO LINK IS MADE: what the bundle imports of
 * `node_modules` is found by the ordinary walk up the directories (the export stands inside the repository),
 * so the directory holds plain files only and is removed whole, at the next start and at teardown.
 *
 * THE ESCAPE, STACK_SERVE=worktree, builds from the working tree as before, for a builder who iterates on its
 * own uncommitted server code. The header then says so in capitals with the uncommitted files that ARE in the
 * bundle, the suite is told (`STACK_SERVED`), and the acceptance suites of tests/net/server refuse the run.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SERVE_SWITCH = 'STACK_SERVE';
export type ServeMode = 'head' | 'worktree';

/** What the server bundle is built from, and what the roles read of the repository at run time (`DEFS_DIR`). */
export const EXPORTED_PATHS: readonly string[] = ['deploy', 'server', 'src', 'data/defs', 'tsconfig.json', 'tsconfig.node.json', 'package.json'];
/** Where the exports stand, relative to the repository (git-ignored). */
export const EXPORT_DIR = 'out/scratch/stack';
const NAMED_MAX = 40;

export function serveMode(value: string | undefined): ServeMode {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || v === 'head') return 'head';
  if (v === 'worktree') return 'worktree';
  throw new Error(`${SERVE_SWITCH}=${JSON.stringify(value)} is not understood: leave it unset (the server processes run the latest commit) or set ${SERVE_SWITCH}=worktree (they run the working tree, uncommitted work and all; the acceptance suites refuse it)`);
}

/** git, read-only towards the shared repository (no optional lock on the index a dozen builders commit through). */
function git(repo: string, args: string[], env: Record<string, string> = {}, input?: string): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env }, ...(input !== undefined ? { input } : {}) });
}

export interface Served {
  mode: ServeMode;
  /** The commit HEAD named when the stack started. */
  commit: string;
  subject: string;
  /** The root the bundle is built from and the definitions are read from: the export, or the repository. */
  root: string;
  files: number;
  ms: number;
  /** Files of `EXPORTED_PATHS` that differ between the working tree and the commit (`XY path`, as `git status` words them). */
  differences: string[];
}

function exportDirOf(repo: string, name: string): string {
  const dir = path.join(repo, ...EXPORT_DIR.split('/'), name);
  const relative = path.relative(path.join(repo, 'out', 'scratch'), dir);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`stack: the export directory ${dir} is not under out/scratch`);
  return dir;
}

/** The export of an earlier start of this stack name is removed (the launcher holds the lock of that name: nothing reads it). */
export function removeExport(repo: string, name: string): void {
  fs.rmSync(exportDirOf(repo, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Files under `EXPORTED_PATHS` that the working tree holds otherwise than the commit does. */
export function uncommitted(repo: string): string[] {
  const out = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...EXPORTED_PATHS]);
  return out
    .split('\0')
    .filter((l) => l.length > 3)
    .map((l) => `${l.slice(0, 2).trim()} ${l.slice(3)}`);
}

/** What the server processes of this start run: the export of HEAD (the default) or the working tree (the escape). */
export function serve(repo: string, name: string, mode: ServeMode): Served {
  const t0 = performance.now();
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`stack: HEAD names no commit in ${repo}`);
  const subject = git(repo, ['log', '-1', '--format=%s', commit]).trim();
  removeExport(repo, name);
  const differences = uncommitted(repo);
  if (mode === 'worktree') return { mode, commit, subject, root: repo, files: 0, ms: performance.now() - t0, differences };
  const dir = exportDirOf(repo, name);
  const tree = path.join(dir, 'tree');
  fs.mkdirSync(tree, { recursive: true });
  const index = path.join(dir, 'index');
  const env = { GIT_INDEX_FILE: index };
  git(repo, ['read-tree', commit], env);
  const listed = git(repo, ['ls-files', '-z', '--', ...EXPORTED_PATHS], env);
  const files = listed.split('\0').filter((f) => f !== '');
  if (files.length === 0) throw new Error(`stack: commit ${commit.slice(0, 8)} holds none of ${EXPORTED_PATHS.join(', ')}`);
  git(repo, ['checkout-index', '-z', '--stdin', `--prefix=${tree.replaceAll('\\', '/')}/`], env, listed);
  fs.rmSync(index, { force: true });
  const missing = files.filter((f) => !fs.existsSync(path.join(tree, f)));
  if (missing.length > 0) throw new Error(`stack: the export of ${commit.slice(0, 8)} is not complete: ${missing.length} of ${files.length} files are missing (${missing.slice(0, 5).join(', ')})`);
  return { mode, commit, subject, root: tree, files: files.length, ms: performance.now() - t0, differences };
}

/** The lines a start prints first about what its server processes are. */
export function serveHeader(s: Served, repo: string): string[] {
  const named = s.differences.slice(0, NAMED_MAX).join(', ') + (s.differences.length > NAMED_MAX ? `, ... (${s.differences.length - NAMED_MAX} more)` : '');
  const commit = `${s.commit.slice(0, 8)} "${s.subject.slice(0, 90)}"`;
  if (s.mode === 'worktree') {
    return [
      `SERVER PROCESSES: THE WORKING TREE (${SERVE_SWITCH}=worktree), NOT COMMIT ${commit}: THE ACCEPTANCE SUITES REFUSE THIS RUN`,
      s.differences.length > 0 ? `IN THE BUNDLE OR THE DEFINITIONS AND NOT COMMITTED (${s.differences.length}): ${named}` : 'nothing under the bundle\'s paths differs from the commit at this minute',
    ];
  }
  return [
    `SERVER PROCESSES: the bundle and the definitions of commit ${commit} (an export of ${s.files} files under ${path.relative(repo, s.root).replaceAll('\\', '/')} in ${Math.round(s.ms)} ms); the suite's own files, the launcher, the page of --page=dev and the baked tiles are the working tree's`,
    s.differences.length > 0 ? `NOT SERVED (uncommitted, ${s.differences.length}): ${named}` : 'nothing under the bundle\'s paths is uncommitted',
  ];
}

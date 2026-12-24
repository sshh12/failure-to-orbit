#!/usr/bin/env node
/**
 * Runs the multi-client suites (tests/net):
 *
 *   npm run test:net [-- part=<name> ...]                                  all of them, with the stacks they need (tests/net/whole.mjs)
 *   npm run stack -- [options] -- npm run test:net -- [vitest arguments]   some of them, on the stack around this run
 *   NET_WITHOUT_STACK=1 npm run test:net -- [vitest arguments]             some of those that need none (tests/net/client)
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (!process.env.STACK_ENDPOINTS && !process.env.NET_WITHOUT_STACK) await import('../../tests/net/whole.mjs');
const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
// (One file at a time: the suites share the stack's one server, and some of them kill it. VITEST_MAX_WORKERS outranks the flag.)
const res = spawnSync(process.execPath, [vitest, 'run', '--no-file-parallelism', ...process.argv.slice(2)], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, NET: '1', VITEST_MAX_WORKERS: '1' },
});
process.exit(res.status ?? 1);

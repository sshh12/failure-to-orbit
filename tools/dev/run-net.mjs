#!/usr/bin/env node
/**
 * Runs the multi-client suites (tests/net), which need a local stack around them:
 *
 *   npm run stack -- [options] -- npm run test:net -- [vitest arguments]
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
if (!process.env.STACK_ENDPOINTS && !process.env.NET_WITHOUT_STACK) {
  console.error('test:net: no local stack around this run (STACK_ENDPOINTS is not set). Start it as: npm run stack -- [options] -- npm run test:net');
  console.error('          (NET_WITHOUT_STACK=1 runs the suites that start their own processes, e.g. to list the collected files.)');
  process.exit(3);
}
const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
// (One file at a time: the suites share the stack's one server, and some of them kill it. VITEST_MAX_WORKERS outranks the flag.)
const res = spawnSync(process.execPath, [vitest, 'run', '--no-file-parallelism', ...process.argv.slice(2)], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, NET: '1', VITEST_MAX_WORKERS: '1' },
});
process.exit(res.status ?? 1);

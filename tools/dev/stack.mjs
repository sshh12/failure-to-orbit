#!/usr/bin/env node
/**
 * `npm run stack`: the whole game on this machine, server and Postgres included.
 *
 *   npm run stack                         runs until interrupted
 *   npm run stack -- [options] -- <cmd>   runs <cmd> with STACK_URL, STACK_ENDPOINTS and STACK_STATE set, then stops
 *   npm run stack -- status | down        what runs; clean up after a launcher that died
 *
 * Starts the launcher deploy/local/stack.mjs, whose options these are, in the machine's one stack slot (heavy.mjs).
 * `status` and `down` take no slot.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const launcher = path.join(repoRoot, 'deploy', 'local', 'stack.mjs');
const args = process.argv.slice(2);

const direct = args[0] === 'status' || args[0] === 'down';
const argv = direct
  ? [launcher, ...args]
  : [path.join(repoRoot, 'tools', 'dev', 'heavy.mjs'), '--class=stack', `--label=stack ${process.env.STACK_NAME ?? ''} ${args.join(' ')}`.trim().slice(0, 120), '--', 'node', 'deploy/local/stack.mjs', ...args];
const res = spawnSync(process.execPath, argv, { cwd: repoRoot, stdio: 'inherit' });
process.exit(res.status ?? 1);

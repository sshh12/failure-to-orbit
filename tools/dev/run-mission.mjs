#!/usr/bin/env node
/**
 * Flies the headless Earth-Moon-Earth mission (tests/mission), minutes of CPU, so it is not part of `npm test`.
 * Extra arguments go to vitest, e.g. `npm run test:mission -- -t "reaches orbit"`.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
const res = spawnSync(process.execPath, [vitest, 'run', ...process.argv.slice(2)], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, MISSION: '1' },
});
process.exit(res.status ?? 1);

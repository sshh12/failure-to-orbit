import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Headless tests (Node, no GPU), beside the code or in tests/unit, tests/universe and tests/render. The file name decides the tier:
 *
 *   *.test.ts        fast   npm test            every commit and CI; a file that takes more than about 5 s is slow
 *   *.slow.test.ts   slow   npm run test:slow   before a deploy
 *
 * Naming a file or a directory (`npx vitest run tests/unit/docking`) runs both tiers of it. Two suites need more than
 * Node and stand behind a switch their npm scripts set: MISSION=1 (npm run test:mission, the whole flight) and
 * NET=1 (npm run test:net, real processes inside a local stack).
 */
const UNIT = ['src/**/', 'server/**/', 'tools/**/', 'tests/unit/**/', 'tests/universe/**/', 'tests/net/universe/**/', 'tests/render/**/'];
const tier = (name: string, include: string[], exclude: string[] = []) => ({ extends: true as const, test: { name, include, exclude: [...configDefaults.exclude, ...exclude] } });

const suite = process.env.MISSION ? 'mission' : process.env.NET ? 'net' : 'unit';
const TIMEOUT = { mission: 900_000, net: 600_000, unit: 30_000 }[suite];

if (!existsSync(path.join(repoRoot, 'data/tiles/earth/manifest.json'))) {
  console.log('data/tiles is absent: the tests that fly over the baked planets skip themselves.');
}

if (!process.env.DAWN_NODE) {
  try {
    createRequire(import.meta.url).resolve('webgpu');
  } catch {
    console.log('the package webgpu is not installed (npm install): the tests that draw with the lite renderer on a phone\'s device skip themselves.');
  }
}

export default defineConfig({
  resolve: { alias: { '@': path.join(repoRoot, 'src') } },
  test: {
    environment: 'node',
    // The real-data suites take gigabytes each: one worker per core exhausts the memory of a large machine.
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS ?? 6),
    testTimeout: TIMEOUT,
    hookTimeout: 60_000,
    projects:
      suite === 'unit'
        ? [tier('fast', UNIT.map((d) => `${d}*.test.ts`), ['**/*.slow.test.ts']), tier('slow', UNIT.map((d) => `${d}*.slow.test.ts`))]
        : [tier(suite, [`tests/${suite}/**/*.test.ts`], UNIT.map((d) => `${d}*.test.ts`))],
  },
});

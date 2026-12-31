#!/usr/bin/env node
/**
 * The tests of one CI job, by suite, and what is to be known of them afterwards: out/ci/tests/*.json for
 * tools/dev/remote.mjs, and the tests that did not run in the job's summary, so that nobody takes them for passed.
 *
 *   node deploy/ci/run-tests.mjs --minutes=40 --suite=fast|slow --shard=2/4
 *   FILES="a.test.ts b.test.ts" node deploy/ci/run-tests.mjs --minutes=40 --suite=files
 *
 * After the given minutes the tests are stopped and the files that were running are named.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
const suite = option('suite');
const shard = option('shard');
const deadline = Date.now() + Number(option('minutes')) * 60_000;
const files = (process.env.FILES ?? '').split(/[\s,]+/).filter(Boolean);

/** For a unit test that names no limit of its own: these machines take a few times as long as the one the limits were set on. */
const PATIENT = '--testTimeout=180000';
const NET = { NET: '1', NET_WITHOUT_STACK: '1' };
/** `[name, arguments, environment]` of each vitest run: files of different suites need runs of their own (vitest.config.ts). */
const runs = {
  fast: () => [['fast', ['--project=fast', `--shard=${shard}`], {}]],
  slow: () => [['slow', ['--project=slow', `--shard=${shard}`, PATIENT], {}]],
  files: () => {
    // (Those of tests/net/universe need no process beside them: they are among the unit tests.)
    const isNet = (f) => f.startsWith('tests/net/') && !f.startsWith('tests/net/universe/');
    const parts = [
      ['units', files.filter((f) => !isNet(f)), {}, PATIENT],
      ['net', files.filter(isNet), NET],
    ];
    return parts.filter(([, list]) => list.length > 0).map(([name, list, env, ...more]) => [name, [...list, ...more], env]);
  },
}[suite]?.();
if (!runs || runs.length === 0) {
  console.error('run-tests: no such suite, or no files');
  process.exit(2);
}

function run([name, args, env]) {
  const report = path.resolve('out/ci/tests', `${name}-${(shard ?? '1/1').replace('/', '-of-')}.json`);
  const child = spawn(process.execPath, [vitest, 'run', '--reporter=default', '--reporter=./deploy/ci/reporter.mjs', ...args], {
    stdio: 'inherit',
    env: { ...process.env, ...env, CI_REPORT: report },
  });
  const timer = setTimeout(() => {
    console.error('run-tests: out of time, stopped');
    child.kill('SIGKILL');
  }, deadline - Date.now());
  return new Promise((resolve) => {
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ name, ok: code === 0, report: fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null });
    });
  });
}

let ok = true;
for (const r of runs) {
  const { name, ok: passed, report } = await run(r);
  ok &&= passed;
  const lines = [`### ${name} ${shard ?? ''}: ${passed ? 'passed' : 'FAILED'}`];
  if (report) {
    lines.push(`${report.passed} passed, ${report.failed.length} failed, ${report.skipped.length} NOT RUN here (no planet data, no graphics, or a limit of speed)`);
    if (!report.done) lines.push('', 'Stopped before its end, while these ran:', ...report.running.map((f) => `- ${f}`));
    if (report.skipped.length > 0) lines.push('', 'Not run:', ...report.skipped.map((s) => `- ${s.file}: ${s.name}`));
    if (report.passed === 0) {
      ok = false;
      lines.push('', 'Not one test ran, which proves nothing.');
    }
  }
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}
process.exit(ok ? 0 : 1);

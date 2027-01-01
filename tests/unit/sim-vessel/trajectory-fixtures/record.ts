/**
 * Records the trajectory fixtures (fixtures.ts) into this directory: those without a file, and with `--again` every one
 * that no longer flies as recorded, with how far its vessels are from where they were. The physics changed on purpose, or
 * it is a fault: say which in the commit.
 *
 *   npx tsx tests/unit/sim-vessel/trajectory-fixtures/record.ts [--again]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLibrary } from '../helpers';
import { FIXTURE_NAMES, flyFixture, fromBits, type FixtureRecording } from './fixtures';

const dir = path.dirname(fileURLToPath(import.meta.url));
const defs = await loadLibrary();
const again = process.argv.includes('--again');

/** How far a flight is from an older one of the same name: the most any vessel both have is off at a sample both have. */
function moved(was: FixtureRecording, is: FixtureRecording): string {
  let [r, v] = [0, 0];
  was.runs.forEach((run, i) =>
    run.samples.forEach((sample, k) =>
      sample.vessels.forEach((old, n) => {
        const now = is.runs[i]?.samples[k]?.vessels[n];
        if (!now) return;
        const off = (key: 'r' | 'v'): number => Math.hypot(...old[key].map((bits, c) => fromBits(bits) - fromBits(now[key][c]!)));
        r = Math.max(r, off('r'));
        v = Math.max(v, off('v'));
      }),
    ),
  );
  return `moved by up to ${r.toPrecision(2)} m and ${v.toPrecision(2)} m/s`;
}

for (const name of FIXTURE_NAMES) {
  const file = path.join(dir, `${name}.json`);
  const was = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : null;
  if (was !== null && !again) {
    console.log(`${name}: already recorded, left alone`);
    continue;
  }
  const a = flyFixture(defs, name);
  const b = flyFixture(defs, name);
  const text = `${JSON.stringify(a, null, 1)}\n`;
  if (text !== `${JSON.stringify(b, null, 1)}\n`) throw new Error(`${name}: two flights of the fixture differ; it is not deterministic and was not recorded`);
  if (text === was) {
    console.log(`${name}: flies as recorded`);
    continue;
  }
  if (was !== null) console.log(`${name}: ${moved(JSON.parse(was) as FixtureRecording, a)}`);
  fs.writeFileSync(file, text);
  const samples = a.runs.reduce((n, r) => n + r.samples.length, 0);
  const vessels = a.runs.reduce((n, r) => n + r.samples[r.samples.length - 1]!.vessels.length, 0);
  console.log(`${name}: recorded ${a.runs.length} run(s), ${a.runs.reduce((n, r) => n + r.steps, 0)} steps, ${samples} samples, ${vessels} vessels, ${a.runs.reduce((n, r) => n + r.events.length, 0)} events (${(text.length / 1024).toFixed(0)} kB)`);
}

/**
 * Flies the grid of hand-over states over every launcher on several cores and writes what became of them to `rates.json`,
 * which the slow tests hold the ascent pilot to:
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx --tsconfig tsconfig.json tests/unit/ascent/record.ts [workers]
 */
import { fork } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { ascentPilots, countOf, fly, letterOf, STATE_CLASSES, STATES_PER_CLASS, type Flown, type HandOver, type Rates } from './handOver';

const defs = await loadDefs(fsDefSource('data/defs'));

if (process.send) {
  process.on('message', (state: HandOver) => void fly(defs, state, ascentPilots(defs, state.vehicle)).then((f) => process.send!(f)));
  process.send(null);
} else {
  const vehicles = Object.keys(defs.vehicles).sort();
  const jobs = vehicles.flatMap((vehicle) => STATE_CLASSES.flatMap((kind) => Array.from({ length: STATES_PER_CLASS }, (_, n): HandOver => ({ vehicle, kind, n }))));
  const ends = new Map<string, string>();
  const endsOf = (vehicle: string, kind: string): string => Array.from({ length: STATES_PER_CLASS }, (_, n) => ends.get(`${vehicle} ${kind} ${n}`)!).join('');
  let next = 0;
  await Promise.all(
    Array.from({ length: Number(process.argv[2] ?? 8) }, () => {
      const worker = fork(process.argv[1]!, [], { execArgv: process.execArgv });
      return new Promise<void>((done, failed) => {
        worker.on('error', failed);
        worker.on('exit', (code) => (code ? failed(new Error(`a worker ended with ${code}`)) : done()));
        worker.on('message', (f: Flown | null) => {
          if (f) {
            ends.set(`${f.state.vehicle} ${f.state.kind} ${f.state.n}`, letterOf(f));
            if (f.outcome === 'lost' && !f.broken) console.log(`lost: ${f.state.vehicle} ${f.state.kind} ${f.state.n}: ${f.said} ${JSON.stringify(f.at)}`);
          }
          if (next < jobs.length) worker.send(jobs[next++]!);
          else worker.disconnect();
        });
      });
    }),
  );
  const rates = Object.fromEntries(vehicles.map((v) => [v, Object.fromEntries(STATE_CLASSES.map((k) => [k, endsOf(v, k)]))])) as Rates;
  writeFileSync('tests/unit/ascent/rates.json', `${JSON.stringify(rates, null, 1)}\n`);
  const tally = (all: string): Record<string, number> => ({ orbit: countOf(all, 'O'), saved: countOf(all, 'S'), explained: countOf(all, 'E'), lost: countOf(all, 'L'), whole: all.length - countOf(all, '-') });
  console.table(Object.fromEntries(STATE_CLASSES.map((k) => [k, tally(vehicles.map((v) => endsOf(v, k)).join(''))])));
  console.table(Object.fromEntries(vehicles.map((v) => [v, tally(STATE_CLASSES.map((k) => endsOf(v, k)).join(''))])));
}

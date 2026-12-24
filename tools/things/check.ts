/**
 * Holds the things of data/defs/things to what they promise (src/render/vehicle/kit/check.ts) and draws the ones named.
 *
 *   npm run things              every thing, checked
 *   npm run things -- <id> ...  these, checked and drawn: out/things/<id>.png
 *
 * Neither needs a GPU. It ends with an error when a thing has a fault.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkThing } from '../../src/render/vehicle/kit/check';
import { loadThings } from './load';
import { sheetOf } from './sheet';

const ids = process.argv.slice(2);
let faults = 0;
for (const thing of await loadThings(undefined, ids)) {
  const report = checkThing(thing);
  faults += report.faults.length;
  console.log(`${thing.id}: ${report.faults.length === 0 ? 'keeps its promises' : `${report.faults.length} faults`}`);
  for (const f of report.faults) console.log(`  ${f.rule}: ${f.where} ${f.what}`);
  for (const n of report.notes) console.log(`  (${n})`);
  if (ids.length === 0) continue;
  const file = path.resolve('out/things', `${thing.id}.png`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, sheetOf(thing));
  console.log(`  ${file}`);
}
if (faults > 0) process.exitCode = 1;

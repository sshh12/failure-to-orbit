/**
 * Records the 17 milestones of the lunar-direct mission, every field as a bit pattern, into
 * tests/unit/session/mission-milestones.json. tests/unit/session/mission.slow.test.ts holds the flight on
 * `createLocalSession` (the objectives observer of src/universe) to it, field by field.
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tests/unit/session/recordMilestones.ts
 *
 * Re-record only together with the golden hash (tests/mission/golden.json): the file states the hash and the
 * step count of the flight it was recorded from, and the test compares both first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MilestoneRecord } from '@/core/contracts/sim';
import { createSession } from '@/session';
import { bits, flyOn } from './helpers';

export interface RecordedMilestone {
  id: string;
  /** Float64 bit pattern of the event time. */
  ut: string;
  /** Every number of the milestone's data by name, as bit patterns. */
  data: Record<string, string>;
}

export interface MilestoneFile {
  description: string;
  hash: string;
  steps: number;
  milestones: RecordedMilestone[];
}

export const MILESTONE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mission-milestones.json');

/** A milestone as the file holds it. */
export function recorded(m: MilestoneRecord): RecordedMilestone {
  const data: Record<string, string> = {};
  for (const key of Object.keys(m.data).sort()) data[key] = bits(m.data[key]!);
  return { id: m.id, ut: bits(m.ut), data };
}

async function main(): Promise<void> {
  const flown = await flyOn(createSession, 'lunar-direct', null);
  if (flown.run.reason !== 'done') throw new Error(`the mission did not complete: ${flown.run.reason} ${flown.run.failure ?? ''}`);
  const file: MilestoneFile = {
    description: 'The milestones of lunar-direct observed by the session of createSession (the objectives observer of src/universe): ids, times and data as float64 bit patterns. Recorded by tests/unit/session/recordMilestones.ts.',
    hash: flown.hash,
    steps: flown.run.stats.steps,
    milestones: flown.run.last.milestones.map(recorded),
  };
  fs.writeFileSync(MILESTONE_FILE, `${JSON.stringify(file, null, 1)}\n`);
  process.stdout.write(`${file.milestones.length} milestones, hash ${file.hash}, ${file.steps} steps -> ${MILESTONE_FILE}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

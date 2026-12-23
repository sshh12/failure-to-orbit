/**
 * The grid of hand-over states over every launcher, held to what was recorded (`record.ts`, `rates.json`). Its files share
 * the launchers, so that they fly side by side. ASCENT_STATES flies fewer states of each class than were recorded.
 */
import { describe, expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { ascentPilots, countOf, fly, letterOf, STATE_CLASSES, STATES_PER_CLASS, type Rates } from './handOver';
import recorded from './rates.json';

const STATES = Math.min(STATES_PER_CLASS, Number(process.env.ASCENT_STATES ?? STATES_PER_CLASS));
/** So many flights of a class may end otherwise than recorded: a change elsewhere moves a state that was on the edge. */
const EDGE = 1;

export async function gridOf(part: number, parts: number): Promise<void> {
  const defs = await loadDefs(fsDefSource('data/defs'));
  const rates = recorded as Rates;
  for (const vehicle of Object.keys(defs.vehicles).sort().filter((_, i) => i % parts === part))
    describe(`${vehicle}, taken over`, () => {
      for (const kind of STATE_CLASSES)
        it(`${kind}: as many reach orbit as were recorded, and no more are lost`, async () => {
          const before = rates[vehicle]?.[kind]?.slice(0, STATES);
          expect(before, 'a launcher without recorded rates').toBeDefined();
          let ends = '';
          const lost: string[] = [];
          for (let n = 0; n < STATES; n++) {
            const f = await fly(defs, { vehicle, kind, n }, ascentPilots(defs, vehicle));
            ends += letterOf(f);
            if (letterOf(f) === 'L') lost.push(`${n}: ${f.said}`);
          }
          const told = `${ends} now, ${before} recorded; lost: ${lost.join('; ')}`;
          expect(countOf(ends, 'O'), told).toBeGreaterThanOrEqual(countOf(before!, 'O') - EDGE);
          expect(countOf(ends, 'L'), told).toBeLessThanOrEqual(countOf(before!, 'L') + EDGE);
        }, 900_000);
    });
}

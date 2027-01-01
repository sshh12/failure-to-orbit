/**
 * The grid of hand-over states over every launcher, held to what was recorded (`record.ts`, `rates.json`). Its files share
 * the launchers, so that they fly side by side. ASCENT_STATES flies fewer states of each class than were recorded.
 */
import { describe, expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { ascentPilots, countOf, fly, launchers, letterOf, STATE_CLASSES, STATES_PER_CLASS, type Rates } from './handOver';
import recorded from './rates.json';

const STATES = Math.min(STATES_PER_CLASS, Number(process.env.ASCENT_STATES ?? STATES_PER_CLASS));
/** So many flights of a class may end otherwise than recorded: a change elsewhere moves a state that was on the edge. */
const EDGE = 1;
/** So many flights of a class are one test: a fall that is flown to orbit takes minutes. */
const AT_ONCE = 5;

export async function gridOf(part: number, parts: number): Promise<void> {
  const defs = await loadDefs(fsDefSource('data/defs'));
  const rates = recorded as Rates;
  for (const vehicle of launchers(defs).filter((_, i) => i % parts === part))
    describe(`${vehicle}, taken over`, () => {
      for (const kind of STATE_CLASSES) {
        let ends = '';
        const lost: string[] = [];
        for (let from = 0; from < STATES; from += AT_ONCE) {
          const to = Math.min(from + AT_ONCE, STATES);
          it(`${kind}: states ${from} to ${to - 1} are flown`, async () => {
            for (let n = from; n < to; n++) {
              const f = await fly(defs, { vehicle, kind, n }, ascentPilots(defs, vehicle));
              ends += letterOf(f);
              if (letterOf(f) === 'L') lost.push(`${n}: ${f.said}`);
            }
          }, 900_000);
        }
        it(`${kind}: as many reach orbit as were recorded, and no more are lost`, () => {
          const before = rates[vehicle]?.[kind]?.slice(0, STATES);
          expect(before, 'a launcher without recorded rates').toBeDefined();
          const told = `${ends} now, ${before} recorded; lost: ${lost.join('; ')}`;
          expect(ends.length, told).toBe(STATES);
          expect(countOf(ends, 'O'), told).toBeGreaterThanOrEqual(countOf(before!, 'O') - EDGE);
          expect(countOf(ends, 'L'), told).toBeLessThanOrEqual(countOf(before!, 'L') + EDGE);
        });
      }
    });
}

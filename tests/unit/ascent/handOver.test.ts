/** The ascent pilot takes a climb over that somebody else has spoilt. A few states: `grid*.slow.test.ts` flies the lot. */
import { expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { ascentPilots, fly, type HandOver } from './handOver';

const defs = await loadDefs(fsDefSource('data/defs'));
const flown = (state: HandOver): ReturnType<typeof fly> => fly(defs, state, ascentPilots(defs, state.vehicle));

it('engines cut in the middle of the climb: it lights them again and reaches orbit', async () => {
  const f = await flown({ vehicle: 'azimuth-pathfinder', kind: 'cut', n: 0 });
  expect(f).toMatchObject({ outcome: 'orbit', damage: [] });
});

it('an engine dead just off the pad: what is left cannot hold the ship, the pilot says so and the crew is down safely', async () => {
  const f = await flown({ vehicle: 'solstice-kestrel', kind: 'engineOut', n: 18 });
  expect(f.outcome).toBe('saved');
  expect(f.said).toMatch(/cannot hold the ship up any more\. The crew is down safely/);
});

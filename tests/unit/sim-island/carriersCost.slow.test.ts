/** A deck full of cargo is stepped 120 times a second for as long as the ship is under way, on the server and on the page. */
import { expect } from 'vitest';
import type { Island } from '@/sim/island';
import { timed } from '../../support/speed';
import { floatingHull, setDown, yardSetup } from '../docking/stacks';
import { loadLibrary } from './helpers';

timed('twenty craft asleep on a raft in the swell cost it less than 60 us a tick', async () => {
  const s = yardSetup(await loadLibrary(), { crate: { mass: 1250, size: [2.5, 2.5, 1] } });
  const [bare, full] = [floatingHull(s, 20), floatingHull(s, 20)];
  for (let k = 0; k < 20; k++) setDown(s, full, 'crate', `c${k}`, -15 + 10 * (k % 4), -100 + 50 * Math.floor(k / 4));
  for (let i = 0; i < 480; i++) full.step();
  expect(full.members.filter((m) => m.vessel.hold?.kind === 'asleep')).toHaveLength(20);
  // The least of many short runs: what else the machine does only adds to it.
  const least = (island: Island): number => {
    let best = Infinity;
    for (let n = 0; n < 400; n++) {
      const t = performance.now();
      for (let k = 0; k < 16; k++) island.step();
      best = Math.min(best, (performance.now() - t) / 16);
    }
    return best * 1000;
  };
  least(full);
  const us = least(full) - least(bare);
  expect(us, `${us.toFixed(1)} us`).toBeLessThan(60);
});

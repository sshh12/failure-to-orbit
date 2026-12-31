/** Whoever stands in a town asks for this 120 times a second, on the server and on the page. */
import { expect } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { timed } from '../../support/speed';
import { islandAt, loadLibrary, setup } from './helpers';
import { block, Documents, fly, lander, near, ROOF, siteOn, withTown } from './town';

timed('a town of twelve modules costs a craft that stands on it less than 80 us a tick', async () => {
  const s = setup(await loadLibrary());
  const site = siteOn(s, 'moon');
  // The least of many short runs: what else the machine does only adds to it.
  const flown = (roof: boolean): number => {
    let best = Infinity;
    for (let n = 0; n < 12; n++) {
      const island = islandAt(withTown(s, new Documents(block(site, 0, 0, 4, 3))), 'moon');
      if (roof) near(island, 1);
      island.add(lander(s, site, 0, 0, (roof ? ROOF : 0) + 0.05, v3.zero()));
      fly(island, 60);
      for (let k = 0; k < 10; k++) {
        const t = performance.now();
        fly(island, 15);
        best = Math.min(best, (performance.now() - t) / 15);
      }
    }
    return best * 1000;
  };
  flown(true);
  const [on, off] = [flown(true), flown(false)];
  expect(on - off).toBeLessThan(80);
});

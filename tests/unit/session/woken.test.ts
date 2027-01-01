/** Somebody else's parked car whose driver has just got in: it is woken by word of the server, and the next picture falls between two ticks. */
import { expect, it } from 'vitest';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import type { IslandImpl } from '@/sim/island/island';
import { viewOfMember } from '@/sim/view/host';
import { present } from '@/sim/view/snapshot';
import { islandAt, loadLibrary } from '../sim-island/helpers';
import { countrySetup, parked } from '../sim-modules/roads';

it('stands on the ground where it stood, and not where the ground will be at the next tick', async () => {
  const s = countrySetup(await loadLibrary(), 'earth');
  const island = islandAt(s, 'earth');
  island.add(parked(s, 'earth', 'jeep'));
  const m = island.member('car')!;
  const { frames } = island as IslandImpl;
  const over = (r: Vec3, lag: number): Vec3 => quat.rotateInv(frames.orientPresented('earth', island.tick, lag), r);
  const stood = over(m.vessel.r, 0);
  for (const lag of [0.002, 0.006]) {
    const shown = { r: v3.clone(m.vessel.r), v: v3.clone(m.vessel.v), q: m.vessel.q } as VesselSnapshot;
    present(frames, viewOfMember(island, m), shown, island.tick, utOfTick(island.tick) - lag, lag, 1 - lag * 120, v3.zero(), v3.zero());
    expect(v3.dist(over(shown.r, lag), stood)).toBeLessThan(0.001);
    expect(v3.dist(shown.rRoot, shown.r)).toBe(0);
  }
});

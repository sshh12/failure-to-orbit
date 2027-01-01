/** A number that is none in one ship: the server runs on, the ship is still there, and the operator reads which ship, when and what. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import type { UniverseHost } from '@/universe/host';
import { loadLibrary } from '../session/fixtures';
import { orbiter } from '../sim-island/helpers';
import { makeRig, type Rig } from './rig';

const hostOf = (rig: Rig): UniverseHost => (rig.core as unknown as { host: UniverseHost }).host;

describe('a ship whose step cannot be flown', () => {
  it('is put to rest where it was, in one line of the log, while the next ship falls on', async () => {
    const defs = await loadLibrary();
    const rig = await makeRig(null);
    const host = hostOf(rig);
    const { mu, radius } = host.frames.info('earth');
    const tick = Math.ceil(await rig.liveTick());
    for (const [id, z] of [['one', 0], ['two', 40_000]] as const) {
      const ship = orbiter(defs, id, 7, mu, radius + 60_000, { x: 0, y: 0, z });
      ship.v = { x: -300, y: 1000, z: 0 };
      host.enter(ship, 'earth', tick);
    }
    await rig.run(2);
    const was = v3.clone(host.vesselOf('one')!.vessel.r);
    const two = v3.clone(host.vesselOf('two')!.vessel.r);
    host.vesselOf('one')!.vessel.v.x = NaN;
    await rig.run(2);
    const lines = rig.logged.filter((l) => l.event === 'broken-step');
    expect(lines).toMatchObject([{ vesselId: 'one', what: ['v.x'], now: 'waiting' }]);
    expect(lines[0]).toHaveProperty('tick');
    expect(lines[0]).toHaveProperty('name');
    expect(v3.dist(host.vesselOf('one')!.vessel.r, was)).toBeLessThan(200);
    expect(v3.dist(host.vesselOf('two')!.vessel.r, two)).toBeGreaterThan(1000);
    // What was written of it can be read again.
    const back = await rig.restart(1);
    await back.run(2);
    expect(v3.isFinite(hostOf(back).vesselOf('one')!.vessel.v)).toBe(true);
  }, 60_000);
});

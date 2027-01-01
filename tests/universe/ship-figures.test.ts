/**
 * MY SHIPS ACROSS THE SEAM: of a `ShipRecord` everything is the directory's but
 * two figures only the holder of the vessel has, its crew and the delta-v it has left. `shipFiguresOf(host, ids)`
 * makes them WHERE THE HOST STANDS, of the host and its port alone; `shipsOf(u, accountId, figures)` makes the
 * message WHERE THE DIRECTORY STANDS. `shipsOf(host, accountId)` is the two together for a host with its
 * directory in its isolate, and the message is the same to the byte.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { shipFiguresOf, shipIdsOf, shipsOf } from '@/universe/messages';
import { controls } from '../unit/sim-island/helpers';
import { circular, fly, rig, ship, type Rig } from './fixtures';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';

/** Ann flies a ferry under thrust in an island; her second ship, a capsule, is parked outside every island; bob's ship is not hers. */
async function scene(): Promise<HostRig> {
  const rg = await hostRig();
  rg.ship('ferry', 'ann', v3.zero(), v3.zero(), FERRY);
  rg.ship('capsule', 'ann', { x: 0, y: 40_000, z: 0 }, v3.zero(), CAPSULE);
  rg.ship('other', 'bob', { x: 0, y: 80_000, z: 0 }, v3.zero(), FERRY);
  rg.seat('ann', 'ferry');
  await rg.fly(1);
  rg.host.input('ann', { kind: 'controls', vesselId: 'ferry', controls: controls({ throttle: 0.5 }), sasHold: null });
  await rg.fly(2);
  return rg;
}

describe('My Ships across the seam: the two figures of a ship where the host stands, the message where the directory stands (request universe-directory-30)', () => {
  it('in one isolate the two halves are the message `shipsOf(host, accountId)` makes, to the byte; a ship the figures do not name states no crew and no delta-v', async () => {
    const rg = await scene();
    const ids = shipIdsOf(rg.u, 'ann');
    expect(ids).toEqual(['capsule', 'ferry']);
    const figures = shipFiguresOf(rg.host, ids);
    // One figure a vessel the host holds: the island's member and the far set's object, each with what it has left.
    expect(figures.map((f) => f.vesselId)).toEqual(['capsule', 'ferry']);
    const ferry = figures.find((f) => f.vesselId === 'ferry')!;
    expect(ferry.deltaVRemaining).toBeGreaterThan(100);
    // (An id the host holds no vessel of is left out.)
    expect(shipFiguresOf(rg.host, ['ferry', 'nobody'])).toEqual([ferry]);
    const whole = shipsOf(rg.host, 'ann');
    expect(JSON.stringify(shipsOf(rg.u, 'ann', figures))).toBe(JSON.stringify(whole));
    expect(whole.ships.find((s) => s.vesselId === 'ferry')!.deltaVRemaining).toBe(ferry.deltaVRemaining);
    // A ship that is not named among the figures: the row's facts, and nothing of the vessel.
    const without = shipsOf(rg.u, 'ann', figures.filter((f) => f.vesselId !== 'ferry'));
    const stated = without.ships.find((s) => s.vesselId === 'ferry')!;
    expect({ crew: stated.crew, deltaVRemaining: stated.deltaVRemaining }).toEqual({ crew: 0, deltaVRemaining: 0 });
    expect(JSON.stringify({ ...stated, crew: 0, deltaVRemaining: 0 })).toBe(JSON.stringify({ ...whole.ships.find((s) => s.vesselId === 'ferry')!, crew: 0, deltaVRemaining: 0 }));
    rg.host.dispose();
  }, 120_000);
});

describe('when a ship was last flown', () => {
  it('is told ship by ship: the one that was left last comes first, and the one that is flown is flown now', async () => {
    const rg = await scene();
    const flown = (): Record<string, number> => Object.fromEntries(shipsOf(rg.host, 'ann').ships.map((s) => [s.vesselId, s.lastFlownWallMs]));
    expect(flown()['ferry']).toBe(rg.u.wall);
    expect(flown()['capsule']).toBeLessThan(rg.u.wall);
    rg.host.input('ann', { kind: 'controls', vesselId: 'ferry', controls: controls({ throttle: 0 }), sasHold: null });
    await rg.fly(1);
    rg.u.leave('ann');
    await rg.fly(5);
    const left = flown()['ferry']!;
    expect(rg.u.vessel('ferry')!.status).toBe('passive');
    expect(left).toBeGreaterThan(flown()['capsule']!);
    rg.seat('ann', 'capsule');
    await rg.fly(2);
    rg.u.leave('ann');
    await rg.fly(60);
    // (Being there, or leaving the game, is no flight.)
    rg.u.connect('ann', 'ANN');
    expect(rg.u.vessel('capsule')!.status).toBe('passive');
    expect(flown()['ferry']).toBe(left);
    expect(flown()['capsule']).toBeGreaterThan(left);
    expect(flown()['capsule']).toBeLessThan(rg.u.wall);
    rg.host.dispose();
  }, 120_000);

  /** She flies it for two minutes and leaves. When that was. */
  const visit = (rg: Rig, id: string, warp = false): number => {
    fly(rg, 'ann', id);
    rg.wait(60);
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    if (warp) expect(rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(100) }).ok).toBe(true);
    rg.wait(60);
    rg.u.leave('ann');
    return rg.time.wallMs();
  };

  it('also of the one she left while time ran a hundred times as fast', async () => {
    const rg = await rig();
    ship(rg, 'first', 'ann', circular(rg.mu, 7_200_000, 0.5, 0, 0));
    ship(rg, 'second', 'ann', circular(rg.mu, 9_000_000, 0.2, 1, 2));
    const first = visit(rg, 'first');
    rg.wait(3600);
    const second = visit(rg, 'second', true);
    rg.wait(600);
    expect(Object.fromEntries(shipsOf(rg.u, 'ann', []).ships.map((s) => [s.vesselId, s.lastFlownWallMs]))).toEqual({ first, second });
  });
});

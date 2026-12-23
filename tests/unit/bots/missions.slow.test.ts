/** The missions of the headless players, on the virtual clock: what they fly on a server that runs, without waiting for it. */
import { beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Seed } from '../../../server/link/messages';
import { DEG } from '@/core/math/scalar';
import { dock } from '../../../bots/missions/dock';
import { launch } from '../../../bots/missions/launch';
import { look } from '../../../bots/observe';
import { library } from '../../net/client/harness/world';
import { KESTREL } from '../client/meetScene';
import { rehearse } from './rehearsal';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await library();
});

it('a player launches from a free pad and is seen in an orbit that stays up', async () => {
  const r = await rehearse(defs, ['ann']);
  expect(launch.missing(r.crew.players, await look(defs, r.crew.documents, ['earth']))).toEqual(['ANN has no ship']);
  await r.through(launch.fly(r.crew));
  const all = await look(defs, r.crew.documents, ['earth']);
  expect(launch.missing(r.crew.players, all)).toEqual([]);
  const seen = all.filter((s) => s.kind === 'ship');
  expect(seen).toHaveLength(1);
  // The server's own list and the public document tell of one orbit.
  const { orbit } = r.crew.players[0]!.fleet[0]!;
  expect(Math.abs(seen[0]!.orbit!.low - orbit!.periapsisAltitude)).toBeLessThan(3000);
  expect(Math.abs(seen[0]!.orbit!.inclination - orbit!.inclination)).toBeLessThan(0.1 * DEG);
}, 600_000);

it('two players whose ships are in orbit already go on from there: they meet, dock and are seen in one ship', async () => {
  const r = await rehearse(defs, ['ann', 'bob']);
  const apart = 600 / (defs.bodies['earth']!.radius + 300_000) / DEG;
  const ship = (ownerId: string, trueAnomalyDeg: number): Seed =>
    ({ form: 'vehicles', orbit: { bodyId: 'earth', periapsisAltitude: 300_000, apoapsisAltitude: 300_000, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg }, crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId, name: ownerId }] });
  await r.world.server.seed(ship('ann', 0), ship('bob', apart));
  await r.world.run(15, () => r.crew.players.every((p) => p.fleet.length === 1));
  await r.through(dock.fly(r.crew));
  expect(dock.missing(r.crew.players, await look(defs, r.crew.documents, ['earth']))).toEqual([]);
  expect(r.crew.players.map((p) => p.told('docked'))).toEqual([1, 1]);
}, 900_000);

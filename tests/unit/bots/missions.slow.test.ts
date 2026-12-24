/** The missions of the headless players, on the virtual clock: what they fly on a server that runs, without waiting for it. */
import { beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Seed } from '../../../server/link/messages';
import { DEG } from '@/core/math/scalar';
import { removeVessel } from '@/universe/removal';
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
  // (The sites keep ships of nobody's ready on their pads: they are in the document too.)
  const seen = all.filter((s) => s.kind === 'ship' && s.ownerIds.includes(r.crew.players[0]!.link.accountId));
  expect(seen).toHaveLength(1);
  // The server's own list and the public document tell of one orbit.
  const { orbit } = r.crew.players[0]!.fleet[0]!;
  expect(Math.abs(seen[0]!.orbit!.low - orbit!.periapsisAltitude)).toBeLessThan(3000);
  expect(Math.abs(seen[0]!.orbit!.inclination - orbit!.inclination)).toBeLessThan(0.1 * DEG);
}, 600_000);

const inOrbit = (ownerId: string, trueAnomalyDeg: number): Seed =>
  ({ form: 'vehicles', orbit: { bodyId: 'earth', periapsisAltitude: 300_000, apoapsisAltitude: 300_000, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg }, crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId, name: ownerId }] });
const apartDeg = (metres: number): number => metres / (defs.bodies['earth']!.radius + 300_000) / DEG;

it('one of two loses the ship on the way to the other: both are given new ones and stand on their pads together', async () => {
  const r = await rehearse(defs, ['ann', 'bob']);
  await r.world.server.seed(inOrbit('ann', 0), inOrbit('bob', apartDeg(3000)));
  await r.world.run(15, () => r.crew.players.every((p) => p.fleet.length === 1));
  const { players, clock } = r.crew;
  void dock.fly(r.crew).catch(() => undefined);
  await r.through(clock.until('on the way', () => players[1]!.ship !== undefined && r.said.some((x) => x.startsWith('ANN: ')), 60));
  const { u } = r.world.server;
  expect(removeVessel(u, u.vessels.get(players[1]!.fleet[0]!.vesselId)!, 'destroyed', true)).toBeTruthy();
  await r.through(clock.until('both on the ground', () => players.every((p) => p.fleet.length === 1 && p.fleet[0]!.surface !== null && p.ship !== undefined), 120));
  expect(r.said).toContain('ANN and BOB: BOB has lost the ship');
  players.forEach((p) => void p.link.close(false));
}, 600_000);

it('two players whose ships are in orbit already go on from there: they meet, dock and are seen in one ship', async () => {
  const r = await rehearse(defs, ['ann', 'bob']);
  await r.world.server.seed(inOrbit('ann', 0), inOrbit('bob', apartDeg(300)));
  await r.world.run(15, () => r.crew.players.every((p) => p.fleet.length === 1));
  await r.through(dock.fly(r.crew));
  expect(dock.missing(r.crew.players, await look(defs, r.crew.documents, ['earth']))).toEqual([]);
  expect(r.crew.players.map((p) => p.told('docked'))).toEqual([1, 1]);
  // They leave nothing of theirs behind.
  const { u } = r.world.server;
  const theirs = [...u.vessels.values()].filter((v) => v.crafts.some((c) => r.crew.players.some((p) => p.link.accountId === c.ownerId))).map((v) => v.id);
  expect(theirs.length).toBeGreaterThan(0);
  for (const p of r.crew.players) await r.through(p.scrapShips());
  expect(theirs.map((id) => u.vessel(id))).toEqual(theirs.map(() => null));
}, 900_000);

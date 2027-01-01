/** A page that has the ground of the place somebody comes in at and no tile of the planet: they stand there and walk, as the server has them. */
import { expect, it } from 'vitest';
import { createRegionHeights, type RegionHeights } from '@/terrain/region';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { firmPlace, LateTiles } from '../../support/firmPlace';
import { LEVEL, yard } from '../../universe/yard';
import { Feet, groundOf, themselves } from './harness/feet';
import { makeShardRig, type ShardRig } from './harness/shard';
import { library, profileOf, World } from './harness/world';

async function comesIn(): Promise<{ world: World<ShardRig>; region: RegionHeights; tiles: LateTiles; ground: () => void }> {
  const defs = yard(await library());
  const site = defs.sites['yard']!;
  const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [site.bodyId]: LEVEL } }, makeShardRig);
  await world.server.start();
  const tiles = new LateTiles(defs, () => LEVEL);
  const region = createRegionHeights(tiles.terrain, defs);
  world.clientTerrain = () => region.terrain;
  const { latDeg, lonDeg } = site.location;
  const up = dirFromLatLon(latDeg * DEG, lonDeg * DEG);
  return { world, region, tiles, ground: () => region.standOn(firmPlace(defs, site.bodyId, up, () => LEVEL)) };
}

it('somebody who comes in waits for the ground of their place and for no more of the planet, and walks where the server has them', async () => {
  const { world, ground } = await comesIn();
  const { session } = world.addBot('ann', profileOf('rtt50', 3));
  // (As a browser draws: a frame waits for nothing.)
  const bot = world.bots[0]!;
  bot.frame = async () => {
    if (!session.replica.island || !session.mayMove()) return;
    session.advance(1 / 60);
    bot.last = session.snapshot();
  };
  void session.universe.enter({ kind: 'place', place: 'quay' });
  await world.run(4);
  expect(session.mayMove()).toBe(false);

  ground();
  await world.run(2);
  expect(session.mayMove()).toBe(true);
  const own = (): Vec3 => groundOf(bot.last!, themselves(bot.last!));
  const from = own();
  const feet = new Feet(world.defs, session);
  feet.go(1);
  await world.run(3);
  feet.go(0);
  await world.run(1);
  expect(v3.dist(own(), from)).toBeGreaterThan(2);
  const theirs = [...world.server.host.islands.values()][0]!.island.person('ann')!.person;
  expect(v3.dist(own(), theirs.p)).toBeLessThan(0.05);
}, 60_000);

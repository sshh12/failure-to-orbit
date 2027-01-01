/** A page that has the ground of the place somebody comes in at and no tile of the planet: they stand there and walk, as the server has them. */
import { expect, it } from 'vitest';
import { createRegionHeights, type RegionHeights } from '@/terrain/region';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { FIRM, firmPlace, LateTiles } from '../../support/firmPlace';
import { LEVEL, yard } from '../../universe/yard';
import { Feet, groundOf, themselves } from './harness/feet';
import { makeShardRig, type ShardRig } from './harness/shard';
import { library, profileOf, World } from './harness/world';

/** `firm`: how far the place's file is the ground itself, m; further out it is 0.9 m too high. */
async function comesIn(firm = FIRM): Promise<{ world: World<ShardRig>; region: RegionHeights; tiles: LateTiles; ground: () => void }> {
  const defs = yard(await library());
  const site = defs.sites['yard']!;
  const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [site.bodyId]: LEVEL } }, makeShardRig);
  await world.server.start();
  const tiles = new LateTiles(defs, () => LEVEL);
  const region = createRegionHeights(tiles.terrain, defs);
  world.clientTerrain = () => region.terrain;
  const { latDeg, lonDeg } = site.location;
  const up = dirFromLatLon(latDeg * DEG, lonDeg * DEG);
  const { radius } = defs.bodies[site.bodyId]!;
  return { world, region, tiles, ground: () => region.standOn(firmPlace(defs, site.bodyId, up, (dir) => LEVEL + (v3.angle(dir, up) * radius > firm ? 0.9 : 0), firm)) };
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

it('somebody who walks on past the firm part of their place before the tiles are here stays where the server has them, and is not moved when the tiles come', async () => {
  const { world, ground, tiles } = await comesIn(12);
  const { session } = world.addBot('ann', profileOf('rtt50', 3));
  const bot = world.bots[0]!;
  /** The furthest the picture ever had them above or under the ground there is, m. */
  let off = 0;
  const own = (): Vec3 => groundOf(bot.last!, themselves(bot.last!));
  bot.frame = async () => {
    if (!session.replica.island || (bot.last === null && !session.mayMove())) return;
    session.advance(1 / 60);
    bot.last = session.snapshot();
    off = Math.max(off, Math.abs(v3.len(own()) - world.defs.bodies[world.defs.sites['yard']!.bodyId]!.radius - LEVEL));
  };
  void session.universe.enter({ kind: 'place', place: 'quay' });
  ground();
  await world.run(3);
  const from = own();
  const feet = new Feet(world.defs, session);
  feet.go(1);
  await world.run(14);
  feet.go(0);
  await world.run(2);
  const theirs = (): Vec3 => [...world.server.host.islands.values()][0]!.island.person('ann')!.person.p;
  expect(v3.dist(own(), from)).toBeGreaterThan(14);
  expect(session.mayMove()).toBe(false);
  expect(v3.dist(own(), theirs())).toBeLessThan(0.1);
  tiles.come();
  await world.run(2);
  expect(session.mayMove()).toBe(true);
  expect(v3.dist(own(), theirs())).toBeLessThan(0.05);
  expect(off).toBeLessThan(0.1);
}, 60_000);

it('at a place without such a file somebody waits for the ground under their feet, and the coarse heights of the planet are not it', async () => {
  const { world, tiles } = await comesIn();
  const { session } = world.addBot('ann', profileOf('rtt50', 3));
  // (As the page asks with every frame: what it waits for is asked for by that.)
  let may = false;
  world.bots[0]!.frame = async () => void (may = session.replica.island !== null && session.mayMove());
  void session.universe.enter({ kind: 'place', place: 'quay' });
  tiles.come('stable');
  await world.run(3);
  expect(session.replica.island).not.toBeNull();
  expect(may).toBe(false);
  tiles.come();
  await world.run(1);
  expect(may).toBe(true);
}, 60_000);

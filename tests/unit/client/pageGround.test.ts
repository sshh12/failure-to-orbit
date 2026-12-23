/**
 * A PAGE WHOSE GROUND IS LATE follows the rule of its server's island: it draws its ship on no ground that is not final. It
 * stands and says why, and goes on when the tiles are in.
 */
import { expect, it } from 'vitest';
import { flatTerrain } from '../session/fixtures';
import { library, profileOf, World } from '../../net/client/harness/world';

it('a page over ground that is not in yet stands and says so, and goes on when it is in', async () => {
  const defs = await library();
  const landed = Object.values(defs.scenarios).find((s) => s.start.kind === 'landed')!.id;
  const world = await World.create({ scenario: landed, defs });
  let arrived = false;
  const waiting: (() => void)[] = [];
  world.clientTerrain = () => ({
    ...flatTerrain(defs),
    loadDisc: () => new Promise((resolve) => (arrived ? resolve({ ok: true }) : void waiting.push(() => resolve({ ok: true })))),
    residency: () => ({ residentLevel: 0, availableLevel: 1, effectiveLevel: 0, complete: arrived }),
  });
  const craft = await world.server.addScenarioCraft(landed, 'ann');
  const bot = world.addBot('ann', profileOf('rtt50', 3));
  // (As a browser draws: a frame waits for nothing.)
  bot.frame = async () => {
    if (!bot.session.replica.island) return;
    bot.session.advance(1 / 60);
    bot.last = bot.session.snapshot();
  };
  await world.seat(bot, craft.vesselId);
  await world.run(1);
  const stands = bot.last!.time.myTick;
  await world.run(1);
  expect(bot.last!.time.myTick).toBe(stands);
  expect(bot.last!.terrain.complete).toBe(false);
  expect(bot.last!.time.limitedBy).toMatchObject({ kind: 'held', text: 'Terrain data loading' });
  arrived = true;
  for (const go of waiting.splice(0)) go();
  await world.run(2);
  expect(bot.last!.time.myTick).toBeGreaterThan(stands + 200);
  expect(bot.last!.time.limitedBy).toBeNull();
}, 60_000);

/**
 * THE GAME OPENED A SECOND TIME WHILE A SHIP FLIES (a friend's link in a new tab, a page loaded anew): the new page takes the
 * session and opens in its menu, where nobody holds a lever. The ship waits for its pilot as after a lost link, until that
 * page takes the flight up. The product's shard and gateway in process.
 */
import { describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

const levers = (throttle: number, pitch = 0): ControlInputs => ({ pitch, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

/** Ann at the levers of a lander on an orbit 2,000 km up. */
async function flying(): Promise<{ world: World<ShardRig>; bot: Bot; vesselId: string }> {
  const defs = await library();
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = 'earth';
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 2_000_000;
  const lib = { ...defs, scenarios: { ...defs.scenarios, orbit: { ...base, id: 'orbit', milestones: [], start: { kind: 'state' as const, bodyId, r: [r, 0, 0] as [number, number, number], v: [0, Math.sqrt(body.mu / r), 0] as [number, number, number], attitude: 'prograde' as const } } } };
  const world = await World.on({ scenario: 'orbit', defs: lib }, makeShardRig);
  await world.server.start();
  const { vesselId } = await world.server.addScenarioCraft('orbit', 'ann', { seated: false });
  const bot = world.addBot('ann', profileOf('rtt50', 3));
  await world.seat(bot, vesselId);
  return { world, bot, vesselId };
}

/** Ann's next page as it opens: its menu draws no flight. */
function menu(world: World<ShardRig>): Bot {
  const page = world.addBot('ann', profileOf('rtt50', 9));
  page.hidden = true;
  return page;
}

/** "Return to ..." */
async function takeUp(world: World<ShardRig>, page: Bot, vesselId: string): Promise<void> {
  page.hidden = false;
  await world.seat(page, vesselId);
}

describe('the game opened a second time while a ship flies', () => {
  it('in a burn with the stick held: the ship is steady with its engine shut within seconds; the new page finds it so and flies it', async () => {
    const { world, bot, vesselId } = await flying();
    const ship = () => world.server.host.islandOfMember(vesselId)!.island.member(vesselId)!.vessel;
    bot.pilot = () => levers(1, 0.3);
    await world.run(3);
    expect(ship().appliedControls.pitch).toBeCloseTo(0.3, 2);

    const page = menu(world);
    await world.run(world.server.u.rules.disconnect.engineCheck + 2);
    expect(bot.session.stores.link.get().state).toBe('takenOver');
    expect(ship().appliedControls.throttle).toBe(0);
    await world.run(10);
    expect(v3.len(ship().w), 'the turn of the ship, rad/s').toBeLessThan(0.01);

    await takeUp(world, page, vesselId);
    page.pilot = () => levers(0.5);
    await world.run(world.server.u.rules.disconnect.engineCheck + 2);
    expect(ship().appliedControls.throttle).toBeCloseTo(0.5, 2);
  }, 120_000);

  it('and gone on with within seconds: the burn is not interrupted', async () => {
    const { world, bot, vesselId } = await flying();
    const throttle = () => world.server.host.islandOfMember(vesselId)!.island.member(vesselId)!.vessel.appliedControls.throttle;
    bot.pilot = () => levers(1);
    await world.run(3);
    const page = menu(world);
    await takeUp(world, page, vesselId);
    let least = 1;
    page.onFrame = () => void (least = Math.min(least, throttle()));
    await world.run(world.server.u.rules.disconnect.engineCheck + 3);
    expect(least).toBe(1);
  }, 120_000);

  it('in time warp: the time of the ship stands while the new page is in its menu, and goes on at 1x when the flight is taken up', async () => {
    const { world, bot, vesselId } = await flying();
    const { u } = world.server;
    const clock = () => u.clocks.get(u.pilots.get('ann')!.clockId!)!;
    expect(bot.session.commands.setWarpLevel(WARP_LEVELS.indexOf(100)).ok).toBe(true);
    await world.run(3);
    expect(clock().rate).toBe(100);

    const page = menu(world);
    await world.run(3);
    const stood = u.tickOf(clock());
    await world.run(20);
    expect(u.tickOf(clock())).toBe(stood);

    await takeUp(world, page, vesselId);
    await world.run(5);
    expect(clock().rate).toBe(1);
    expect((u.tickOf(clock()) - stood) / 120).toBeGreaterThan(4);
    expect((u.tickOf(clock()) - stood) / 120).toBeLessThan(7);
    expect(page.session.snapshot().activeVesselId).toBe(vesselId);
  }, 120_000);
});

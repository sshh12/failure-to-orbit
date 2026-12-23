/** A page whose pilot goes from a clock ahead back to an earlier one, against the product's shard and gateway. */
import { describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { propagate } from '@/sim/orbit';
import { setFromCom } from '@/sim/island/frames';
import { makeShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World } from '../../net/client/harness/world';

const HOUR = 3600 * TICKS_PER_SECOND;

describe('a pilot who goes to an earlier time', () => {
  it('after an hour ahead she takes a ship on the live clock: the picture is of now at once, and her levers work', async () => {
    const world = await World.on({ scenario: 'qa-leo', defs: await library() }, makeShardRig);
    const { server } = world;
    await server.start();
    const first = await server.addScenarioCraft('qa-leo', 'ann', { seated: false });
    // Her second ship, half an hour further along the same orbit, stays on the live clock.
    const second = await server.addScenarioCraft('qa-leo', 'ann', { seated: false });
    const held = server.host.farObject(second.vesselId)!.object;
    const now = server.u.liveTick();
    const at = propagate(held.orbit!, now / TICKS_PER_SECOND + 1800);
    server.u.remove(second.vesselId, 'recovered', true);
    server.host.settle();
    const ship = held.vessel;
    ship.id = `${second.vesselId}-b`;
    ship.crafts[0]!.craftId = ship.id;
    setFromCom(ship, at.r, at.v);
    server.host.enter(ship, 'earth', now, server.u.live.id, { seated: false });
    server.host.settle();

    const bot = world.addBot('ann', profileOf('rtt50', 5));
    await world.seat(bot, first.vesselId);
    await world.run(1);
    const s = bot.session;
    const ahead = (): number => s.peek().time!.myTick - server.u.liveTick();
    const roll = async (x: number): Promise<void> => {
      bot.pilot = () => ({ ...NEUTRAL_CONTROLS, roll: x, translate: { ...NEUTRAL_CONTROLS.translate } });
      await world.run(1.5);
    };
    const applied = (id: string): number | null => server.host.islandOfMember(id)?.island.seatOf('ann')?.controls.roll ?? null;

    expect(s.commands.jump!({ tick: server.u.liveTick() + HOUR }).ok).toBe(true);
    await world.run(2);
    expect(ahead()).toBeGreaterThan(HOUR - TICKS_PER_SECOND);
    await roll(0.5);
    expect(applied(first.vesselId)).toBeCloseTo(0.5, 1);
    await roll(0);

    const left = s.universe.detach();
    await world.run(1);
    await left;
    const taken = s.universe.attach(ship.id);
    await world.run(1.5);
    expect(await taken).toMatchObject({ ok: true, clockId: server.u.live.id });
    // Not the old time run down, and not a picture that waits for the live clock to reach it.
    expect(ahead()).toBeGreaterThanOrEqual(0);
    expect(ahead()).toBeLessThan(TICKS_PER_SECOND / 2);
    expect(bot.stats.corrections.maxSize).toBe(0);
    expect(bot.stats.resyncsAsked).toBe(0);
    await roll(0.5);
    expect(applied(ship.id)).toBeCloseTo(0.5, 1);
    await roll(-0.5);
    expect(applied(ship.id)).toBeCloseTo(-0.5, 1);
    world.finish();
    expect(bot.hashes.different).toBe(0);
    s.dispose();
  }, 60_000);

  it.each(['saw it lift off', 'has its lift-off from the record'])('she goes home with the ship she is in: on her page, which %s, the live clock is there at once, the ship where its orbit has it now, the mission time goes on, and her levers work', async (how) => {
    const world = await World.on({ scenario: 'qa-leo', defs: await library() }, makeShardRig);
    const { server } = world;
    await server.start();
    const { vesselId } = await server.addScenarioCraft('qa-leo', 'ann', { seated: false });
    const orbit = server.host.farObject(vesselId)!.object.orbit!;
    // She has flown for a quarter of an hour.
    const FLOWN = 900;
    const recorded = how !== 'saw it lift off';
    const left = server.u.liveTick() - FLOWN * TICKS_PER_SECOND;
    if (recorded) server.u.vessel(vesselId)!.liftoffTick = left;
    const bot = world.addBot('ann', profileOf('rtt50', 5));
    await world.seat(bot, vesselId);
    if (!recorded) bot.session.setFlight({ surfaceTargets: [], liftoffUt: left / TICKS_PER_SECOND });
    await world.run(1);
    const s = bot.session;
    const met: number[] = [];
    const ahead = (): number => s.peek().time!.myTick - server.u.liveTick();
    const roll = async (x: number): Promise<void> => {
      bot.pilot = () => ({ ...NEUTRAL_CONTROLS, roll: x, translate: { ...NEUTRAL_CONTROLS.translate } });
      await world.run(1.5);
    };
    const applied = (): number | null => server.host.islandOfMember(vesselId)?.island.seatOf('ann')?.controls.roll ?? null;
    expect(s.commands.jump!({ tick: server.u.liveTick() + 30 * HOUR }).ok).toBe(true);
    await world.run(2);
    expect(ahead()).toBeGreaterThan(30 * HOUR - TICKS_PER_SECOND);
    // (The thirty hours she passed over are hers: the ship's own time ran through them.)
    const flown = s.peek().readouts!.met;
    expect(flown).toBeGreaterThan(FLOWN + 30 * 3600);

    expect(s.commands.home!()).toMatchObject({ ok: true });
    for (let k = 0; k < 60; k++) {
      await world.run(1 / 60);
      met.push(s.peek().readouts!.met);
    }
    expect(server.u.pilots.get('ann')).toMatchObject({ clockId: server.u.live.id, vesselId });
    // Not a picture between says another mission time.
    expect(Math.min(...met)).toBeGreaterThan(flown - 1);
    expect(Math.max(...met)).toBeLessThan(flown + 5);
    expect(ahead()).toBeGreaterThanOrEqual(0);
    expect(ahead()).toBeLessThan(TICKS_PER_SECOND / 2);
    const row = server.u.vessel(vesselId)!;
    const place = propagate(orbit, row.headTick / TICKS_PER_SECOND).r;
    expect(Math.hypot(row.x - place.x, row.y - place.y, row.z - place.z)).toBeLessThan(200);
    await roll(0.5);
    expect(applied()).toBeCloseTo(0.5, 1);
    await roll(-0.5);
    expect(applied()).toBeCloseTo(-0.5, 1);
    expect(bot.stats.corrections.maxSize).toBe(0);
    expect(bot.stats.resyncsAsked).toBe(0);
    world.finish();
    expect(bot.hashes.different).toBe(0);
    s.dispose();
  }, 60_000);
});

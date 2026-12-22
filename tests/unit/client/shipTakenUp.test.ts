/** What a pilot finds in a ship: her own mission time, whatever was flown before and whoever saw her leave, and her engines as they run. */
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { makeShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World } from '../../net/client/harness/world';

const LAUNCH = 'fleet-azimuth-pathfinder';

describe('the ship under the pilot', () => {
  it('has a mission clock at nought for the next launch; a ship that another page takes up again shows her own time and keeps her engines running', async () => {
    const base = await library();
    const scenario = { ...base.scenarios[LAUNCH]!, milestones: [] };
    const defs: DefLibrary = { ...base, scenarios: { ...base.scenarios, [LAUNCH]: scenario } };
    const pads = defs.sites[scenario.site]!.pads;
    const next = pads.find((p) => p.id !== scenario.pad && p.class === pads.find((q) => q.id === scenario.pad)!.class)!;
    const world = await World.on({ scenario: LAUNCH, defs }, makeShardRig);
    await world.server.start();
    const first = await world.server.addScenarioCraft(LAUNCH, 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf('rtt50', 3));
    await world.seat(bot, first.vesselId);
    let held = true;
    let staged: string | null = null;
    bot.pilot = (s, commands) => {
      if (!held && staged !== s.activeVesselId && s.readouts.throttle > 0.9) {
        staged = s.activeVesselId;
        commands.stage();
      }
      return { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: held ? 0 : 1 };
    };
    const met = (): number => bot.session.peek().readouts.met;
    await world.run(2);
    expect(met()).toBe(0);
    held = false;
    await world.run(20);
    const flown = met();
    expect(flown).toBeGreaterThan(10);

    // She leaves this flight and launches again.
    held = true;
    let seated: string | null = null;
    let lost = 0;
    const detached = bot.session.universe.detach();
    await world.run(4);
    await detached;
    void bot.session.universe
      .spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: next.id, slot: { kind: 'live' }, name: 'SECOND' })
      .then((r) => {
        seated = r.ok ? r.vesselId : r.reason;
        if (bot.session.seatState.kind === 'gone') lost++;
      });
    await world.run(20, () => {
      // (The ship she left has come down meanwhile. That is no word about the one she sits down in.)
      if (seated !== null && bot.session.seatState.kind === 'gone') lost++;
      return seated !== null && bot.session.peek().activeVesselId === seated;
    });
    expect(lost).toBe(0);
    expect(bot.session.peek().activeVesselId, String(seated)).toBe(seated);
    await world.run(3);
    expect(met()).toBe(0);
    held = false;
    await world.run(8);
    expect(met()).toBeGreaterThan(1);
    expect(met()).toBeLessThan(9);

    // Another page, another session: the ship's own time.
    const before = met();
    const since = world.scheduler.now();
    const again = world.addBot('ann', profileOf('rtt50', 9));
    await world.seat(again, seated!);
    await world.run(1);
    expect(again.session.peek().readouts.met).toBeCloseTo(before + (world.scheduler.now() - since) / 1000, 0);
    // (No lever was moved on this page yet.)
    await world.run(3);
    expect(again.session.peek().readouts.throttle).toBe(1);
    expect(again.session.peek().readouts.thrust).toBeGreaterThan(0);
    bot.session.dispose();
    again.session.dispose();
  }, 120_000);
});

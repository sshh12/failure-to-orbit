/**
 * "Autopilot to orbit" on a networked ship behind a 150 ms round trip: from the pad to an orbit that stays up, on the
 * public controls alone; and it gives the ship back at the first touch of the stick.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createFlightAssist } from '@/app/assist';
import type { DefLibrary } from '@/core/contracts/defs';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { DEFAULT_BINDINGS } from '@/input';
import { OrbitAutopilot, type AutopilotEnd } from '@/pilot/orbitAutopilot';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await library();
});

async function seated(scenario: string): Promise<{ world: World; bot: Bot; caps: VehicleCapabilities }> {
  const world = await World.create({ scenario, defs });
  const craft = await world.server.addScenarioCraft(scenario, 'ann', {});
  const bot = world.addBot('ann', profileOf('rtt150', 5));
  await world.seat(bot, craft.vesselId);
  await world.run(1);
  return { world, bot, caps: analyzeVehicle(defs, defs.vehicles[defs.scenarios[scenario]!.vehicle]!) };
}

describe('autopilot to orbit at 150 ms', () => {
  it('flies the ship from the pad into orbit and hands it back', async () => {
    const { world, bot, caps } = await seated('fleet-solstice-kestrel');
    const ends: { end: AutopilotEnd; lever: number }[] = [];
    const auto = new OrbitAutopilot(bot.session, (end, lever) => ends.push({ end, lever }));
    expect(auto.engage(caps)).toBeNull();
    // (The autopilot sets the controls itself; the bot adds none.)
    bot.pilot = () => {
      auto.tick();
      return null;
    };
    for (let t = 0; t < 1000 && ends.length === 0; t += 20) await world.run(20);
    expect(ends).toEqual([{ end: { kind: 'orbit', text: expect.any(String) }, lever: 0 }]);
    const r = bot.session.peek().readouts;
    expect(r.periapsisAltitude).toBeGreaterThan(180_000);
    expect(r.apoapsisAltitude).toBeLessThan(260_000);
    expect(auto.engaged).toBe(false);
  }, 400_000);

  it('taken over in flight it goes on from there, and the stick takes the ship back', async () => {
    const { world, bot, caps } = await seated('fleet-azimuth-pathfinder');
    const ends: AutopilotEnd[] = [];
    const auto = new OrbitAutopilot(bot.session, (end) => ends.push(end));
    let pressed = false;
    bot.pilot = (s, commands) => {
      if (auto.engaged) {
        auto.tick();
        return null;
      }
      if (!s.readouts.sasEnabled) commands.setSasEnabled(true);
      if (!pressed && s.readouts.throttle > 0.9) {
        pressed = true;
        commands.stage();
      }
      return { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 };
    };
    await world.run(40);
    expect(bot.session.peek().readouts.altitudeAsl).toBeGreaterThan(1000);
    expect(auto.engage(caps)).toBeNull();
    await world.run(60);
    const s = bot.session.peek();
    // It did not mistake the burning first stage for a spent one, and it is bending the path.
    expect(s.staging.nextStage).toBe(1);
    expect(s.readouts.horizontalSpeed).toBeGreaterThan(100);
    auto.playerInput({ pitch: 0, yaw: 0.02, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 });
    expect(auto.engaged).toBe(true);
    auto.playerInput({ pitch: 1, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 });
    expect(auto.engaged).toBe(false);
    expect(ends.map((e) => e.kind)).toEqual(['player']);
    await world.run(5);
    expect(bot.session.peek().readouts.thrust).toBeGreaterThan(0);
  }, 200_000);
});

describe('the hand-over on the pad at 150 ms', () => {
  it('the SAS is on, on the server too, and the guide says what to press first', async () => {
    const { world, bot } = await seated('fleet-azimuth-pathfinder');
    const id = bot.session.activeVesselId!;
    const onServer = (): boolean | undefined => world.server.host.islandOfMember(id)?.island.member(id)?.vessel.sas.enabled;
    expect(onServer()).toBe(false);
    const assist = createFlightAssist({ defs, session: bot.session, bindings: DEFAULT_BINDINGS, storage: null, notify: () => undefined, setThrottle: () => undefined, padStay: () => bot.session.stores.rules.get().pads.maxStay });
    bot.onFrame = (s) => assist.update(s, 1 / 60, true);
    await world.run(2);
    expect(bot.session.peek().readouts.sasEnabled).toBe(true);
    expect(onServer()).toBe(true);
    expect(assist.card?.key).toEqual({ verb: 'Press', caps: ['Z'] });
  });
});

/** The stick thrown from one side to the other around a picture that came late, with a button pressed in between: page and server take it in one order. */
import { describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS, type ControlInputs } from '@/core/contracts/controls';
import { library, profileOf, World } from '../../net/client/harness/world';

const roll = (x: number): ControlInputs => ({ ...NEUTRAL_CONTROLS, roll: x, translate: { ...NEUTRAL_CONTROLS.translate } });

describe('the stick and a button when a picture comes late', () => {
  it.each(['rtt0', 'rtt50', 'rtt300'] as const)('the craft turns on the page as it does on the server (%s)', async (line) => {
    const world = await World.create({ scenario: 'qa-leo', defs: await library() });
    const { vesselId } = await world.server.addScenarioCraft('qa-leo', 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf(line, 5));
    await world.seat(bot, vesselId);
    const s = bot.session;
    let side = 1;
    bot.pilot = () => roll(side);
    await world.run(1);
    for (let late = 1; late <= 12; late++) {
      bot.hidden = true;
      await world.run(late / 60);
      bot.hidden = false;
      s.setControls(roll(-side));
      expect(s.commands.toggleLights().ok).toBe(true);
      await world.run(0.5);
      side = -side;
      await world.run(0.5);
    }
    await world.run(1);
    world.finish();
    expect(bot.stats.inputsLost).toBe(0);
    expect(bot.hashes.first).toEqual([]);
    expect(bot.hashes.different).toBe(0);
    expect(world.server.host.islandOfMember(vesselId)!.island.seatOf('ann')!.controls.roll).toBe(side);
    s.dispose();
  }, 120_000);
});

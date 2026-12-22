/** Whose hands are on a ship, as another pilot's page shows it (at the next pad and at another site). */
import { expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { makeShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

it('names the pilot of every ship in view, however far', async () => {
  const defs0 = await library();
  const base = defs0.scenarios['lunar-direct']!;
  const site = defs0.sites[base.site]!;
  const padClass = site.pads.find((p) => p.id === base.pad)!.class;
  const next = site.pads.find((p) => p.id !== base.pad && p.class === padClass)!;
  const far = Object.values(defs0.sites).find((s) => s.id !== site.id && s.pads.some((p) => p.class === padClass))!;
  const at = (id: string, siteId: string, pad: string | undefined): [string, ScenarioDef] => [id, { ...base, id, site: siteId, milestones: [], ...(pad !== undefined ? { pad } : {}) }];
  const scenarios = Object.fromEntries([at('pad-a', site.id, base.pad), at('pad-b', site.id, next.id), at('pad-c', far.id, far.pads.find((p) => p.class === padClass)!.id)]);
  const defs: DefLibrary = { ...defs0, scenarios: { ...defs0.scenarios, ...scenarios } };
  const world = await World.on({ scenario: 'pad-a', defs }, makeShardRig);
  await world.server.start();
  const seat = async (scenario: string, name: string, seed: number): Promise<{ bot: Bot; ship: string }> => {
    const { vesselId } = await world.server.addScenarioCraft(scenario, name, { seated: false });
    const bot = world.addBot(name, profileOf('rtt150', seed));
    await world.seat(bot, vesselId);
    return { bot, ship: vesselId };
  };
  const ann = await seat('pad-a', 'ann', 3);
  const bob = await seat('pad-b', 'bob', 4);
  const cat = await seat('pad-c', 'cat', 5);
  const helms = (): Record<string, string | null> => Object.fromEntries(ann.bot.session.peek().vessels.map((v) => [v.id, v.helm.callsign]));

  await world.run(4, () => helms()[cat.ship] === 'CAT');
  expect(helms()).toMatchObject({ [ann.ship]: 'ANN', [bob.ship]: 'BOB', [cat.ship]: 'CAT' });

  for (const { bot } of [ann, bob, cat]) bot.session.dispose();
}, 60_000);

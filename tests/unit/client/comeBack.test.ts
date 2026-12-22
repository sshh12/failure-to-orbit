/** A pilot whose page was reloaded comes back as a new session of the same account, on the product's shard and gateway in process: her ship, and the ships around it. */
import { expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { makeShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

const inView = (bot: Bot) => Object.fromEntries(bot.session.peek().vessels.map((v) => [v.id, v.crafts[0]?.ownerCallsign ?? null]));

it('sees her neighbour on the next pad again, with his callsign', async () => {
  const defs0 = await library();
  const base = defs0.scenarios['lunar-direct']!;
  const site = defs0.sites[base.site]!;
  const padClass = site.pads.find((p) => p.id === base.pad)!.class;
  const next = site.pads.find((p) => p.id !== base.pad && p.class === padClass)!;
  const on = (id: string, pad: string | undefined): ScenarioDef => ({ ...base, id, milestones: [], ...(pad !== undefined ? { pad } : {}) });
  const defs: DefLibrary = { ...defs0, scenarios: { ...defs0.scenarios, 'pad-a': on('pad-a', base.pad), 'pad-b': on('pad-b', next.id) } };
  const world = await World.on({ scenario: 'pad-a', defs }, makeShardRig);
  await world.server.start();
  const a = await world.server.addScenarioCraft('pad-a', 'ann', { seated: false });
  const b = await world.server.addScenarioCraft('pad-b', 'bob', { seated: false });
  const ann = world.addBot('ann', profileOf('rtt150', 3));
  const bob = world.addBot('bob', profileOf('rtt150', 4));
  await world.seat(ann, a.vesselId);
  await world.seat(bob, b.vesselId);
  await world.run(2);
  const both = { [a.vesselId]: 'ANN', [b.vesselId]: 'BOB' };
  expect(inView(ann)).toMatchObject(both);

  world.bots.splice(world.bots.indexOf(ann), 1);
  ann.session.dispose();
  await world.run(10);
  const back = world.addBot('ann', profileOf('rtt150', 5));
  await world.run(2);
  expect(back.session.stores.ships.get().find((s) => s.vesselId === a.vesselId)?.sessionState).toBe('flownHere');
  await world.seat(back, a.vesselId);
  await world.run(2);
  expect(inView(back)).toMatchObject(both);
  expect(inView(bob)).toMatchObject(both);
  back.session.dispose();
  bob.session.dispose();
}, 60_000);

/** Another pilot's ship at a distance: outside one's own island, so all there is of it is what is said of what is near. */
import { expect, it } from 'vitest';
import { NetSession } from '@/client/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { library } from '../../net/client/harness/world';
import { EGRET, KESTREL, meet, PELICAN, STILL } from './meetScene';

for (const bob of [KESTREL, PELICAN])
  it(`is seen as it is when it coasts with its engines off (${bob.vehicleId}): the parts it still has, under its own name, and no stage of long ago is seen to fire`, async () => {
    const m = await meet(await library(), { ann: EGRET, bob }, { crossing: { speed: 60, seconds: 300 } });
    m.ann.bot.pilot = m.bob.bot.pilot = () => STILL;
    const seen = new Set<string>();
    m.ann.bot.onFrame = (s) => {
      const ship = s.vessels.find((v) => v.id === m.bob.vesselId);
      if (ship) seen.add(`${ship.name}, ${ship.crafts[0]!.ownerCallsign}: ${ship.parts.map((p) => p.instanceId).sort().join(' ')}`);
    };
    await m.world.run(5);
    const ship = m.world.server.host.vesselOf(m.bob.vesselId)!.vessel;
    expect([...seen]).toEqual([`Tern (seeded), BOB: ${ship.parts.map((p) => p.instanceId).sort().join(' ')}`]);
    expect(m.ann.bot.events.filter((e) => e.event.type === 'stageFired')).toEqual([]);
  }, 60_000);

it('is not left in the picture when it went while the page was being told everything anew', async () => {
  const { world, ann } = await meet(await library(), { ann: EGRET, bob: KESTREL }, { gap: 2000 });
  const page = ann.bot.session as unknown as { askResync(why: string): void };
  const line = ann.bot.line as unknown as { receive(m: ServerMessage): void };
  const at = { x: 6_371_000, y: 0, z: 0 };
  const stands = (id: string): void => {
    line.receive({ type: 'frames', entries: [{ index: 60, ref: { kind: 'body', body: 'earth' }, anchor: at }] });
    line.receive({ type: 'nearSet', tick: ann.bot.session.replica.tick, entries: [{ is: 'came', what: 'vessel', id, vehicle: 0, revision: 0, rights: [] }, { is: 'rest', id, frame: 60, p: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 }, channels: null }] });
  };
  const seen = (): string[] => [...ann.bot.session.near.statesAt(ann.bot.session.replica.tick).keys()].sort();
  const bob = seen();
  stands('parked');
  await world.run(20);
  expect(seen()).toEqual([...bob, 'parked'].sort());

  page.askResync('for the test');
  await world.run(20);
  expect(seen()).toEqual(bob);

  stands('parked');
  ann.bot.socket.disconnect();
  await world.run(20);
  expect(ann.bot.session.stores.link.get().state).toBe('online');
  expect(seen()).toEqual(bob);
  // (Said again, it stays.)
  stands('parked');
  await world.run(20);
  expect(seen()).toEqual([...bob, 'parked'].sort());
}, 60_000);

it('is there for the next flight on the same link too, with the parts it still has', async () => {
  const { world, ann, bob } = await meet(await library(), { ann: EGRET, bob: KESTREL }, { gap: 2000 });
  const parts = (): string[] | undefined => ann.bot.session.snapshot().vessels.find((v) => v.id === bob.vesselId)?.parts.map((p) => p.instanceId).sort();
  const ship = world.server.host.vesselOf(bob.vesselId)!.vessel.parts.map((p) => p.instanceId).sort();
  await world.run(3);
  expect(parts()).toEqual(ship);
  // (The page goes to its menu and back: the link stays.)
  NetSession.prototype.dispose.call(ann.bot.session);
  await world.run(1);
  Object.assign(ann.bot, { session: new NetSession({ link: ann.bot.line, defs: world.defs, terrain: world.clientTerrain() }) });
  await world.run(3);
  expect(ann.bot.session.stores.link.get().state).toBe('online');
  expect(parts()).toEqual(ship);
}, 60_000);

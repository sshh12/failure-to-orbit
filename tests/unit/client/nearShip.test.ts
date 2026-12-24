/** Another pilot's ship at a distance: outside one's own island, so all there is of it is what is said of what is near. */
import { expect, it } from 'vitest';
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

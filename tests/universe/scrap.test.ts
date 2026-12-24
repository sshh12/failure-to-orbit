/** AN OWNER SCRAPS A CRAFT: it is out of the universe, and nothing of anybody else's goes with it. */
import { describe, expect, it } from 'vitest';
import { padsOf } from '@/universe/pads';
import { circular, craft, fly, pick, rig, ship, type Rig } from './fixtures';

/** `ids` as one ship, each craft its own owner's. */
function docked(rg: Rig, ...owners: string[]): void {
  const rec = ship(rg, 'station', owners[0]!, circular(rg.mu, 7_000_000));
  rg.u.unindexOwners(rec);
  for (const [i, owner] of owners.entries()) if (i > 0) rec.crafts.push(craft(`module-${i}`, owner));
  rg.u.indexOwners(rec);
}

describe('scrapping a craft', () => {
  it('takes the ship out of the universe, where giving it up leaves it for whoever boards it; a stranger can do neither', async () => {
    const rg = await rig();
    ship(rg, 'kept', 'ann', circular(rg.mu, 7_000_000));
    ship(rg, 'gone', 'ann', circular(rg.mu, 7_100_000));
    expect(rg.u.abandon('bob', 'gone', true)).toBe(false);
    expect(rg.u.abandon('ann', 'kept')).toBe(true);
    expect(rg.u.abandon('ann', 'gone', true)).toBe(true);
    expect(pick(rg.effects(), 'removed').map((e) => [e.vesselId, e.reason])).toEqual([['gone', 'recovered']]);
    expect(rg.u.vessel('kept')).toMatchObject({ crafts: [{ ownerId: null }] });
  });

  it('leaves the ship to the others who own a part of it; the last of them takes it out', async () => {
    const rg = await rig();
    docked(rg, 'ann', 'bob');
    expect(rg.u.abandon('ann', 'station', true)).toBe(true);
    expect(rg.u.vessel('station')!.crafts.map((c) => c.ownerId)).toEqual([null, 'bob']);
    expect(rg.u.abandon('bob', 'module-1', true)).toBe(true);
    expect(rg.u.vessel('station')).toBeNull();
  });

  it('from the seat on the pad: the next launch has the pad at once', async () => {
    const rg = await rig();
    const pad = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
    const facts = { vehicleId: 'x', massKg: 50_000, diameter: 2, radius: 15, command: true };
    const launch = (who: string, id: number) => {
      rg.u.connect(who);
      return rg.u.spawn(who, id, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot: { kind: 'live' }, name: 'Test' }, facts);
    };
    const first = launch('ann', 1);
    if (first.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('ann');
    rg.wait(5);
    expect(rg.u.abandon('ann', first.vesselId, true)).toBe(true);
    expect(rg.u.vessel(first.vesselId)).toBeNull();
    expect(rg.u.pilots.get('ann')!.vesselId).toBeNull();
    expect(launch('bob', 2)).toMatchObject({ state: 'seated', padId: pad.padId });
  });

  it('on its way up from the pad: the pad is made safe, and free again after that', async () => {
    const rg = await rig();
    const pad = [...padsOf(rg.u).values()].find((p) => p.class === 'light')!;
    rg.u.connect('ann');
    const first = rg.u.spawn('ann', 1, { vehicleId: 'x', site: pad.siteId, pad: pad.padId, slot: { kind: 'live' }, name: 'Test' }, { vehicleId: 'x', massKg: 50_000, diameter: 2, radius: 15, command: true });
    if (first.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('ann');
    rg.wait(5);
    rg.u.liftedOff(first.vesselId, rg.u.liveTick());
    expect(rg.u.abandon('ann', first.vesselId, true)).toBe(true);
    const phase = () => rg.u.padStates(pad.siteId).find((s) => s.padId === pad.padId)!.state;
    expect(phase()).toBe('safing');
    rg.wait(rg.u.rules.pads.safingTime + 1);
    expect(phase()).toBe('free');
  });

  it('does not take it from under a pilot who sits in it', async () => {
    const rg = await rig();
    docked(rg, 'ann', 'bob');
    fly(rg, 'bob', 'station');
    expect(rg.u.abandon('bob', 'module-1')).toBe(true);
    expect(rg.u.abandon('ann', 'station', true)).toBe(true);
    expect(rg.u.vessel('station')).not.toBeNull();
    expect(rg.u.leave('bob').ok).toBe(true);
  });
});

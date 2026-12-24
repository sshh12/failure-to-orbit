/** AN OWNER SCRAPS A CRAFT: it is out of the universe, and nothing of anybody else's goes with it. */
import { describe, expect, it } from 'vitest';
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

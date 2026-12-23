/**
 * THE ISLAND FUZZER'S SEEDS 1268 AND 1842, REDUCED TO THEIR CAUSE (found by the gate's second thousand at builder
 * F5's stop: seed 1268, operation 15, and seed 1842, operation 24, both an `attach`: "s3 is in island i2 for the
 * directory and not in the island"; the cause found by builder F6).
 *
 * FOUR THINGS MATTER, not three: a pilot flies on the live clock; a SECOND pilot flies beside her on a clock of
 * his own, ahead; a ship of a third owner is parked inside the join distance of both (the first island admits
 * THE VESSEL ITSELF as its copy: an island of the clock that paces a parked ship takes it out of the far set;
 * the second island, of another clock, holds a copy MADE FOR IT BY VALUE); and the owner comes and takes the
 * seat of her ship (U8b: the live clock; the directory opens an island for the seat, and the two islands of the
 * live clock merge in the pass of the seat).
 *
 * THE FAULT WAS THE HOST'S (`UniverseHost.islandOfMember`): at the merge the row of the ship names the island it
 * is going to, which does not hold it yet, and the host then took "the first island that holds a member of that
 * id": the island of the OTHER clock, with its clone, which is no vessel to move. The ship stayed in the seat's
 * island, which closed and gave it back to the far set; the directory counted it among the vessels of an island
 * that never held it. Without the second pilot (the first test, builder F5's three operations) there is no
 * clone to be found first, and nothing fails.
 */
import { describe, expect, it } from 'vitest';
import { hostRig, type HostRig } from './hostRig';
import { TPS, LENT } from './fixtures';

/** The host against the directory, island by island: what the directory counts in an island is in it, and the other way round. */
function held(rg: HostRig): string[] {
  const faults: string[] = [];
  for (const rec of rg.u.islands.values()) {
    const island = rg.host.islands.get(rec.id)?.island;
    const members = new Set(island?.members.map((m) => m.vessel.id) ?? []);
    for (const id of rec.vessels) if (!members.has(id)) faults.push(`${id} is in island ${rec.id} for the directory and not in the island`);
    for (const id of rec.copies.keys()) if (!members.has(id)) faults.push(`island ${rec.id} holds a copy of ${id} for the directory and not in the island`);
    for (const id of members) if (!rec.vessels.has(id) && !rec.copies.has(id)) faults.push(`the island ${rec.id} holds ${id}, which the directory does not count in it`);
    // The vessel itself is never a copy made by value.
    for (const id of rec.vessels) if (rg.host.clonesOf(rec.id).includes(id)) faults.push(`${id} is a vessel of island ${rec.id} and the island holds a copy made by value under its id`);
  }
  return faults;
}

describe('an owner takes the seat of her parked ship while islands hold its copy (the island fuzzer\'s seeds 1268 and 1842)', () => {
  it('one island of the same clock holds the copy: the ship is a member of the island the directory says holds it, at every pass from the seat on', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    rg.parked('a', 'ann', 0);
    const first = rg.seat('ann', 'a').islandId;
    rg.run(1);
    rg.parked('d', 'dan', -683);
    // The pilot's island admits the copy at its next look.
    for (let k = 0; k < 150 && !rg.u.islands.get(first)!.copies.has('d'); k++) rg.run(0.1);
    expect([...rg.u.islands.get(first)!.copies.keys()]).toEqual(['d']);
    expect(rg.host.islands.get(first)!.island.member('d')).toBeTruthy();
    // Dan takes the seat of his ship.
    rg.u.connect('dan', 'DAN');
    const seat = rg.u.attach('dan', 'd');
    expect(seat).toMatchObject({ ok: true, clockId: 'live' });
    rg.host.settle();
    for (let k = 0; k < 100; k++) {
      rg.run(0.1);
      expect(held(rg), `pass ${k}`).toEqual([]);
    }
    expect(rg.u.vessel('d')).toMatchObject({ status: 'attended' });
    rg.host.dispose();
  }, 120_000);

  it('an island of ANOTHER clock holds a copy of it by value as well: THE VESSEL ITSELF goes to the seat\'s island (not looked for in the island that holds the clone, which the host happens to hold first), every copy of it leaves the records and the islands IN THE CALL OF THE SEAT, the seat\'s island merges into its neighbour of the live clock, and the pilot is at the helm of a member', async () => {
    const rg = await hostRig(LENT, { padDuties: false });
    const live = rg.u.liveTick();
    // Bob 600 m ahead of where the ship will be parked, on a clock of his own, 110 s ahead (his island is the one the
    // host holds first); Ann on the live clock, 216 m behind it.
    rg.parked('b', 'bob', 600, live + 110 * TPS);
    const second = rg.seat('bob', 'b');
    rg.parked('a', 'ann', -216);
    const first = rg.seat('ann', 'a');
    expect(first.clockId).toBe('live');
    expect(second.clockId).not.toBe('live');
    rg.run(1);
    // Dan's ship, parked inside the join distance of both.
    rg.parked('d', 'dan', 0);
    const copies = (islandId: string): string[] => [...(rg.u.islands.get(islandId)?.copies.keys() ?? [])];
    for (let k = 0; k < 300 && !(copies(first.islandId).includes('d') && copies(second.islandId).includes('d')); k++) rg.run(0.1);
    expect(copies(first.islandId)).toEqual(['d']);
    expect(copies(second.islandId)).toEqual(['d']);
    // The island of the clock that paces it holds the vessel itself; the island of the other clock a copy by value.
    expect(rg.host.clonesOf(first.islandId)).toEqual([]);
    expect(rg.host.clonesOf(second.islandId)).toEqual(['d']);
    expect(rg.host.farObject('d')).toBeNull();
    const itself = rg.host.islands.get(first.islandId)!.island.member('d')!.vessel;
    expect(held(rg)).toEqual([]);

    // Dan takes the seat of his ship: an island of the live clock for the seat, which merges into Ann's.
    rg.u.connect('dan', 'DAN');
    expect(rg.u.attach('dan', 'd')).toMatchObject({ ok: true, clockId: 'live' });
    rg.host.settle();
    expect(held(rg), 'after the seat').toEqual([]);
    for (let k = 0; k < 100; k++) {
      rg.run(0.1);
      expect(held(rg), `pass ${k}`).toEqual([]);
    }
    const row = rg.u.vessel('d')!;
    expect(row).toMatchObject({ status: 'attended', clockId: 'live' });
    // One island of the live clock holds Ann's ship and Dan's: the ship that was parked is THE SAME VESSEL, by value.
    expect(row.islandId).toBe(rg.u.vessel('a')!.islandId);
    const hosted = rg.host.islands.get(row.islandId!)!;
    expect(hosted.island.member('d')!.vessel).toBe(itself);
    expect(hosted.island.member('d')).toMatchObject({ attended: true });
    expect(hosted.island.seatOf('dan')?.vesselId).toBe('d');
    // The other clock's island no longer counts it (it is on a clock now: U2), and holds nothing under its id.
    expect(copies(second.islandId)).toEqual([]);
    expect(rg.host.islands.get(second.islandId)!.island.member('d')).toBeNull();
    expect(rg.host.farObject('d')).toBeNull();
    rg.host.dispose();
  }, 120_000);
});

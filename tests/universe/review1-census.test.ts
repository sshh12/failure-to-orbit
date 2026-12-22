/**
 * REVIEW 1, FINDING 10: the public census delta never reported a manoeuvre of an attended vessel
 * (`CensusBook.build` compares `VesselRec.revision`, which only a written row moved; an island's report set the
 * state and left the revision). The reviewer's run: a 20 s burn, the census polled every 2 s for 40 s: 20 deltas,
 * none names the vessel. `CensusEntry.thrusting`: "its elements are refreshed at 1 Hz and at burn end".
 */
import { describe, expect, it } from 'vitest';
import { CensusBook } from '@/universe/messages';
import { TPS, at, circular, fly, rig, ship } from './fixtures';

describe('review 1, finding 10: the census is told of a manoeuvre', () => {
  it('a 20 s burn, the census polled every 2 s: every delta during the burn names the vessel, its revision moves once a second and once more at the end of the burn, and not while it coasts', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 8_000_000);
    ship(rg, 'burner', 'ann', s);
    ship(rg, 'other', 'bob', circular(rg.mu, 9_000_000, 1, 1, 1));
    fly(rg, 'ann', 'burner');
    const island = rg.u.islandOf('burner')!;
    const rec = rg.u.vessel('burner')!;
    const book = new CensusBook(rg.u, 2, 64);
    let seq = book.build(rg.earth);
    const speed = Math.hypot(s.v.x, s.v.y, s.v.z);
    let dv = 0;
    /** One control tick of the island: the vessel where it is, `burning` adds 6.4 m/s^2 along its velocity (128 m/s in 20 s). */
    const control = (burning: boolean): void => {
      rg.wait(4 / TPS);
      if (burning) dv += 6.4 * (4 / TPS);
      const tick = rg.u.liveTick();
      const k = 1 + dv / speed;
      expect(rg.u.report(island.id, island.epoch, tick, [at('burner', rg.earth, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: s.v.x * k, y: s.v.y * k, z: s.v.z * k } }, { integrated: burning })])).toBe(true);
    };
    const poll = (): string[] => {
      const delta = book.delta(rg.earth, seq);
      seq = book.build(rg.earth);
      return delta ? delta.changed.map((x) => x.vesselId) : ['<no delta>'];
    };
    // Coasting for four seconds: nothing to tell.
    const before = rec.revision;
    for (let i = 0; i < 120; i++) control(false);
    expect(rec.revision).toBe(before);
    expect(poll()).toEqual([]);
    // The burn: 20 s, polled every 2 s.
    const named: boolean[] = [];
    for (let p = 0; p < 10; p++) {
      for (let i = 0; i < 60; i++) control(true);
      named.push(poll().includes('burner'));
    }
    expect(named).toEqual(new Array(10).fill(true));
    // Once a second while it burns (the first report of the burn tells at once): 20 or 21 in 20 s, not 600.
    const during = rec.revision - before;
    expect(during).toBeGreaterThanOrEqual(20);
    expect(during).toBeLessThanOrEqual(21);
    // The end of the burn is told at once, with the new orbit; then it coasts and nothing more is told.
    control(false);
    expect(rec.revision).toBe(before + during + 1);
    const entry = poll();
    expect(entry).toEqual(['burner']);
    expect(Math.hypot(rec.vx, rec.vy, rec.vz) - speed).toBeGreaterThan(127);
    for (let i = 0; i < 300; i++) control(false);
    expect(rec.revision).toBe(before + during + 1);
    expect(poll()).toEqual([]);
  });
});

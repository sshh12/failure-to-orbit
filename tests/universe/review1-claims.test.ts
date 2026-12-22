/**
 * THE TWO SEEDS THE ISLAND FUZZER LEFT OPEN (hand-off 0.00.C; the fix round after review 1 analysed both and
 * mended each at its cause), as rule tests on directory records with their twins. The fuzzer's own tests of the
 * two (tests/universe/fuzz-islands.test.ts) are plain tests now.
 *
 * SEED 238: a copy beside a RESERVED COPY. The island sorts a member out of the Armed tier when any other
 * member is inside its armed margin, and its host admits what is inside the join distance of any member; the
 * directory measured a copy's margin and its parting against the island's OWN vessels only. So a copy beside a
 * reserved copy did not hold the island, its reservation was let go every `reservationReleaseDelay` and asked
 * for again, and a copy the host had admitted beside another copy was parted at every report and admitted again.
 */
import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/core/math/vec3';
import { TPS, at, beside, circular, coast, fly, pick, rig, ship, type Rig } from './fixtures';

/** A tug with its pilot on a circular orbit and parked ships `along` metres from it on the same orbit's line. */
async function tugAndParked(along: Record<string, number>): Promise<{ rg: Rig; islandId: string; report: () => boolean }> {
  const rg = await rig();
  const s = circular(rg.mu, 7_000_000);
  const t0 = rg.u.liveTick();
  const where = (tick: number, x: number): { r: Vec3; v: Vec3 } => beside(coast(rg, s, t0, tick), { x, y: 0, z: 0 });
  ship(rg, 'tug', 'tom', where(t0, 0), t0, {}, 3);
  for (const [id, x] of Object.entries(along)) ship(rg, id, `owner-${id}`, where(t0, x), t0, {}, 3);
  fly(rg, 'tom', 'tug');
  const island = rg.u.islandOf('tug')!;
  const report = (): boolean => {
    const tick = rg.u.tickOf(rg.u.clocks.get(island.clockId)!);
    return rg.u.report(island.id, island.epoch, tick, [at('tug', rg.earth, where(tick, 0))]);
  };
  return { rg, islandId: island.id, report };
}

describe('seed 238 of the island fuzzer: a copy is measured against every other member of its island', () => {
  it('a copy inside the armed margin of a RESERVED COPY holds the island until it is reserved itself, and keeps its reservation while it stands there', async () => {
    // The tug, a parked ship 150 m from it, and a second one 150 m beyond the first: 300 m from the tug (outside
    // the tug's armed margin of 200 m), 144 m from the first one's sphere (inside its margin).
    const { rg, islandId, report } = await tugAndParked({ near: 150, beyond: 300 });
    const island = rg.u.islands.get(islandId)!;
    const hold = rg.u.rules.claim.reservationReleaseDelay;
    expect(rg.u.admit(islandId, 'near').ok).toBe(true);
    expect(island.heldFor.has('reservation')).toBe(true);
    expect(rg.u.reserve(islandId, island.epoch, 'near').ok).toBe(true);
    expect(island.heldFor.has('reservation')).toBe(false);
    // The second copy is admitted beside the reserved one: THE ISLAND HOLDS (U4: it never steps a tick in which
    // an unreserved copy is inside the margin of a member), and a report that moves on is refused.
    expect(rg.u.admit(islandId, 'beyond', { gap: 144, closingSpeed: 0 }).ok).toBe(true);
    expect(island.heldFor.has('reservation')).toBe(true);
    rg.wait(1);
    expect(report()).toBe(false);
    expect(rg.u.reserve(islandId, island.epoch, 'beyond').ok).toBe(true);
    expect(island.heldFor.has('reservation')).toBe(false);
    expect(report()).toBe(true);
    rg.effects();
    // It stands there for longer than the release delay: its reservation is not let go and asked for again.
    for (let i = 0; i < hold + 5; i++) {
      rg.wait(1);
      expect(report()).toBe(true);
    }
    expect(island.copies.get('beyond')).toMatchObject({ reservation: 'granted' });
    expect(rg.u.vessels.get('beyond')!.reservation).toMatchObject({ islandId });
    expect(pick(rg.effects(), 'islandInput').filter((e) => e.input.kind === 'reservation')).toEqual([]);
    expect(rg.u.vessels.get('beyond')!.headTick).toBeLessThan(island.tick - hold * TPS);
  });

  it('a copy the host admitted beside another copy is not parted while it hangs together with the island through that copy; one that no longer does leaves', async () => {
    // tug - 1,500 m - first - 900 m - second: the second is 2,400 m from the tug (beyond twice the join distance
    // of 1 km) and 894 m from the first copy.
    const { rg, islandId, report } = await tugAndParked({ first: 1500, second: 2400, far: 5000 });
    const island = rg.u.islands.get(islandId)!;
    expect(rg.u.admit(islandId, 'first', { gap: 900, closingSpeed: 0 }).ok).toBe(true);
    expect(rg.u.admit(islandId, 'second', { gap: 894, closingSpeed: 0 }).ok).toBe(true);
    for (let i = 0; i < 3; i++) {
      rg.wait(1);
      expect(report()).toBe(true);
    }
    // Still there: no `remove` at one report and `add` at the next.
    expect([...island.copies.keys()].sort()).toEqual(['first', 'second']);
    // A copy 2,600 m beyond the second hangs together with nothing (the host would not have admitted it): it leaves.
    expect(rg.u.admit(islandId, 'far', { gap: 900, closingSpeed: 0 }).ok).toBe(true);
    rg.wait(1);
    expect(report()).toBe(true);
    expect([...island.copies.keys()].sort()).toEqual(['first', 'second']);
  });
});

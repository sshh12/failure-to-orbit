/**
 * REVIEW 3 OF THE PACKAGE, FINDINGS 4 AND 7, BY THE LEAD's LAWS OF REQUEST
 * universe-directory-55 - one craft's seat in another's hands. The review's probes B2 and A1 (out/scratch/
 * universe-directory-review-3/b-host.test.ts, a-directory.test.ts) made cases.
 *
 * F4 (and request -51's path 2, flown). A SEAT NAMES ITS CRAFT AND IS GIVEN IN THAT CRAFT, OR REFUSED AND TOLD - wherever the
 *    craft has gone between the take and the stamp (a seat queued in an island its vessel leaves by value travels with the
 *    vessel); NEVER IN ANOTHER PILOT's CRAFT. The probe's `armPort` on Ann's ferry by Bob is the case: it is refused.
 * F7. A PILOT AT HOLD HAS NOT LEFT HER SHIP: no reservation, claim or dock of it by another is granted while she holds; dock
 *    and undock move every pilot aboard, the held included; leaving hold changes nothing until the seat is given. Nobody is
 *    ever on no clock.
 */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { Island, IslandInput, IslandMember } from '@/sim/island';
import { assembleVessel, seededCraftIds } from '@/sim/vessel';
import { armPort } from '@/sim/vessel/modules/dockingPortState';
import { FERRY_PORT, STATION_PORT, TANDEM, tandemLibrary } from '../unit/docking/dockSession';
import { EPOCH, TPS, beside, circular, fly, rig, ship, world, type Rig } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

/**
 * THE ONE FACT, as far as the directory's records can say it (the review's probe A, stricter than the fuzzer's "sits in X,
 * which is gone"): a pilot seated in a row that is gone or a tombstone, seated and on no clock, on a clock her vessel is not
 * on, aboard a row that is not attended, or a member whose vessel is not her seat. Empty: one fact.
 */
function oneFact(u: Rig['u']): string[] {
  const out: string[] = [];
  for (const p of u.pilots.values()) {
    if (p.vesselId === null) {
      if (p.clockId !== null && !p.holding && !u.clocks.get(p.clockId)) out.push(`${p.accountId}: no vessel, clock ${p.clockId} gone`);
      continue;
    }
    const row = u.row(p.vesselId);
    if (!row) out.push(`${p.accountId}: seated in "${p.vesselId}", which has no row`);
    else if (row.status === 'tombstone') out.push(`${p.accountId}: seated in "${p.vesselId}", a tombstone (it names "${row.mergedInto}")`);
    if (p.clockId === null) out.push(`${p.accountId}: seated in "${p.vesselId}"${p.holding ? ' at hold' : ''}, on no clock`);
    if (!p.holding && row && row.status !== 'tombstone' && row.clockId !== p.clockId) out.push(`${p.accountId}: on clock ${p.clockId}, her vessel "${row.id}" on ${row.clockId}`);
    if (!p.holding && row && row.status !== 'tombstone' && row.status !== 'attended' && row.status !== 'cruising') out.push(`${p.accountId}: aboard "${row.id}", whose row says ${row.status}`);
    if (p.clockId !== null && u.clocks.get(p.clockId)?.members.get(p.accountId)?.vesselId !== p.vesselId) out.push(`${p.accountId}: seat "${p.vesselId}", her clock's member says "${u.clocks.get(p.clockId)?.members.get(p.accountId)?.vesselId}"`);
  }
  for (const rec of u.vessels.values()) if (rec.status === 'attended' && u.pilotsAboard(rec.id).length === 0) out.push(`"${rec.id}" is attended and nobody is aboard`);
  return out;
}

const holding = (island: Island, craftId: string): IslandMember | null => island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === craftId)) ?? null;

/** Where the islands have `accountId`: the member and the craft that seat him, else what his queued seat names, else null. */
function islandWord(rg: HostRig, accountId: string): { vesselId: string | null; craftId: string | null; how: string } | null {
  const hosted = [...rg.host.islands.values()];
  for (const h of hosted) {
    const s = h.island.seatOf(accountId);
    if (s) return { vesselId: s.vesselId, craftId: s.craftId, how: `seated in island ${h.id}` };
  }
  for (const h of hosted) {
    const q = h.island.queued().find((x) => x.kind === 'seat' && x.accountId === accountId && x.aboard) as Extract<IslandInput, { kind: 'seat' }> | undefined;
    if (q) return { vesselId: q.craftId ? (holding(h.island, q.craftId)?.vessel.id ?? null) : q.vesselId, craftId: q.craftId ?? null, how: `a seat queued in island ${h.id} for tick ${q.tick}` };
  }
  return null;
}

describe('review 3, finding 4: a seat queued in an island its vessel leaves by value (request -55, F4; request -51, path 2)', () => {
  it("WHERE IS BOB: he attaches to the pair between two passes (his seat queued in the island, naming his station); before the pass Ann's warp key takes the pair to another island by value - the island the pair enters seats him IN HIS OWN CRAFT, the directory says the same at every pass, and his armPort on Ann's ferry is refused", async () => {
    const { defs, system } = await world();
    const { lib } = tandemLibrary(defs, 'station', 0);
    const rg = await hostRig(undefined, { padDuties: false, recordOps: true, shared: true }, { defs: lib, system, epochTick: EPOCH });
    const ids = seededCraftIds();
    const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
    const bobCraft = pair.crafts[1]!.craftId;
    pair.crafts[0]!.ownerId = 'ann';
    pair.crafts[1]!.ownerId = 'bob';
    pair.r = { x: rg.leo, y: 0, z: 0 };
    pair.v = { x: 0, y: Math.sqrt(rg.mu / rg.leo), z: 0 };
    pair.q = quat.identity();
    pair.w = v3.zero();
    pair.hold = null;
    pair.surface = 'none';
    pair.anchor = null;
    for (const id of [FERRY_PORT, STATION_PORT]) armPort(pair, pair.parts.findIndex((p) => p.instanceId === id), true);
    rg.u.account('ann');
    rg.u.account('bob');
    rg.host.enter(pair, rg.earth, rg.u.liveTick());
    rg.seat('ann', pair.id);
    rg.u.connect('bob', 'BOB');
    const PASS = 12;
    const base = rg.time.upMs();
    const faults: string[] = [];
    let moved = false;
    try {
      for (let k = 1; k <= 66 + 3 * TPS; k++) {
        rg.time.advance(base + (k * 1000) / TPS + 0.001 - rg.time.upMs());
        if (k === 66) {
          // Between two passes: Bob's attach, answered OK, his seat queued in the island for the tick the clock stands at.
          expect(rg.u.attach('bob', pair.id, null)).toMatchObject({ ok: true });
          rg.host.settle();
          expect(islandWord(rg, 'bob')?.how ?? '', 'his seat waits in the island\'s queue').toMatch(/^a seat queued in island/);
        }
        if (k === 68) {
          // Before the pass: Ann's 2x on the live clock, which Bob agrees to, forks the pair (physics warp) - to another island, by value.
          const before = rg.u.vessel(pair.id)!.islandId;
          const asked = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
          rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: asked.proposalId!, accept: true });
          rg.host.settle();
          moved = rg.u.vessel(pair.id)!.islandId !== before;
        }
        if (k % PASS !== 0) continue;
        await rg.host.runAwaited({ upMs: rg.time.upMs() });
        if (k < 72) continue;
        const dir = rg.u.pilots.get('bob')?.vesselId ?? null;
        const isl = islandWord(rg, 'bob');
        if ((dir !== (isl?.vesselId ?? null) || isl?.craftId !== bobCraft) && faults.length < 2) faults.push(`at live ${rg.u.liveTick()} the directory has Bob in ${JSON.stringify(dir)} (his craft ${bobCraft}), the island ${JSON.stringify(isl)}`);
      }
      expect(moved, 'the pair left the island Bob\'s seat was queued in').toBe(true);
      const dir = rg.u.pilots.get('bob')!;
      const isl = islandWord(rg, 'bob');
      expect(faults, 'passes at which the island and the directory gave two answers').toEqual([]);
      expect(isl, 'where the island seats Bob at the end').toMatchObject({ vesselId: dir.vesselId, craftId: bobCraft });
      // What he can do from where the island has him: his own craft's port, not Ann's.
      const port = pair.parts.find((p) => p.instanceId === FERRY_PORT)!;
      const annPort = `${pair.crafts[port.craft]!.craftId}/${port.instanceId}`;
      const disarm = rg.host.input('bob', { kind: 'command', vesselId: dir.vesselId!, command: { kind: 'armPort', portId: annPort, armed: false } });
      expect(disarm.receipt?.outcome?.ok ?? false, "Bob's armPort on the port of Ann's ferry").toBe(false);
    } finally {
      rg.host.dispose();
    }
  });
});

describe('review 3, finding 7: a pilot at hold whose ship a stranger claims (request -55, F7)', () => {
  it('BOB HOLDS IN HIS SHIP; ANN\'s ISLAND BESIDE IT ADMITS IT AND ASKS ITS RESERVATION: refused while he holds, so nothing claims or docks it - he leaves hold and is seated in his ship on a clock; the one fact holds at every step', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'bob-ship', 'bob', s);
    ship(rg, 'ann-ship', 'ann', beside(s, { x: 150, y: 0, z: 0 }));
    fly(rg, 'bob', 'bob-ship');
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'hold', on: true })).toMatchObject({ ok: true, rate: 0 });
    rg.wait(5);
    const ann = fly(rg, 'ann', 'ann-ship');
    const island = rg.u.islands.get(ann.islandId!)!;
    rg.u.admit(island.id, 'bob-ship');
    const reserved = rg.u.reserve(island.id, island.epoch, 'bob-ship');
    expect(reserved, "the reservation of Bob's ship while he holds in it").toEqual({ ok: false, reason: 'Its pilot is aboard, at hold' });
    expect(rg.u.commit(island.id, island.epoch, 'bob-ship').ok, 'a claim of it').toBe(false);
    expect(rg.u.dock('ann-ship', 'bob-ship'), 'a dock with it').toBeNull();
    expect(rg.u.row('bob-ship')!.status).toBe('passive');
    expect(oneFact(rg.u), 'the one fact while he holds').toEqual([]);
    const off = rg.u.timeRequest('bob', 0, { kind: 'hold', on: false });
    expect(off, "Bob's leave of the hold").toMatchObject({ ok: true });
    expect(rg.u.pilots.get('bob')).toMatchObject({ vesselId: 'bob-ship', holding: false });
    expect(rg.u.pilots.get('bob')!.clockId).not.toBeNull();
    expect(rg.u.timeRequest('bob', rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!), { kind: 'setRate', warpIndex: 0 }).ok, 'a time request of his after it').toBe(true);
    expect(oneFact(rg.u), 'the one fact at the end').toEqual([]);
  });
});

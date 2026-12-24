/**
 * THE STREAM CARRIES THE STEP SCHEDULE (protocol 9; request universe-directory-38, the lead's decision of request
 * contact-docking-6: WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD;
 * `IslandStream.stepped`).
 *
 * An island advances a tick either by a step or on rails, and the two do not give the same bits. A replica cannot
 * see every reason its server steps (an input of another account, a contact the server follows). Every step of a
 * recording island is reported (`AdvanceReport.stepped`), and the host's stream carries it to every session that
 * holds the island as `stepped` records, in stamp order with the operations, a run joined while no session has
 * been handed it; a replica steps where the records say and advances on rails elsewhere (src/sim/island/schedule.ts;
 * ./replica.ts follows it). What a replica makes of the records is the client's (and tests/unit/docking/
 * schedule.test.ts holds the island's side to the bit); this case holds THE STREAM: the other session is told
 * EXACTLY THE TICKS THE SERVER'S ISLAND STEPPED, from the tick it entered the island on, and its replica, which
 * follows them, is the island's hash at every control tick.
 *
 * THE SCENE: Ann's ferry and Bob's, 30 m apart on the low orbit, each pilot at her own helm, in ONE island (two
 * sessions). It coasts, Ann burns for a second and a half, and it coasts again.
 */
import { describe, expect, it } from 'vitest';
import type { IslandOpMessage } from '@/core/contracts/wire';
import { HostMessages } from '@/universe/messages';
import { FERRY, hostRig } from './hostRig';
import { Replica, sameIsland, wireExact } from './replica';

describe('the stream carries the step schedule (request universe-directory-38)', () => {
  it('TWO SESSIONS ON ONE ISLAND: the other session is told, in `stepped` records stamped at the end of each run and in order with the operations, exactly the ticks the server\'s island stepped from the tick it entered on, a run joined between two sends; its replica, following them, is the island\'s hash at every control tick', async () => {
    const rg = await hostRig(undefined, { recordOps: true, padDuties: false });
    const feed = new HostMessages(rg.host);
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 30, undefined, FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    // (Thirty metres apart on one orbit: formation makes the two islands one at its first look.)
    for (let k = 0; k < 5; k++) {
      rg.time.advance(100);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
    }
    const islandId = rg.u.vessels.get('alpha')!.islandId!;
    expect(rg.u.vessels.get('beta')!.islandId, 'one island').toBe(islandId);
    const pair = { id: 'alpha' };
    // (Bob's session is the one looked at; Ann's inputs are given to the host as her gateway would give them.)
    const bob = new Replica(rg, feed, 'bob');
    const records: IslandOpMessage[] = [];
    const sync = (): void => {
      for (const m of bob.sync('none')) if (m.type === 'islandOp') records.push(m);
    };
    sync();
    const entered = rg.host.islands.get(islandId)!.island.tick;
    /** Every tick the server's island stepped from (`AdvanceReport.stepped`). */
    const stepped: number[] = [];
    rg.host.listener = {
      ...rg.host.listener,
      advanced: (id, report) => {
        if (id === islandId && report.stepped) for (let t = report.stepped.first; t < report.stepped.first + report.stepped.count; t++) stepped.push(t);
      },
    };
    let compared = 0;
    const passes = 90;
    for (let pass = 0; pass < passes; pass++) {
      if (pass === 20 || pass === 65) expect(rg.host.input('ann', { kind: 'controls', vesselId: pair.id, controls: wireExact({ throttle: pass === 20 ? 1 : 0 }), sasHold: null }).acceptance.accepted).toBe(true);
      rg.time.advance(pass % 3 === 2 ? 34 : 33);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      feed.take('ann');
      sync();
      if (sameIsland(bob)) compared++;
    }
    // THE SCENE: the island stepped (the burn), and coasted before and after.
    expect(stepped.length).toBeGreaterThan(100);
    expect(stepped[0]!).toBeGreaterThanOrEqual(entered);
    // EXACTLY THE TICKS THE SERVER STEPPED, from the tick Bob's session entered on, in runs stamped at their end.
    const told: number[] = [];
    for (const r of bob.heardRuns) for (let t = r.first; t < r.first + r.count; t++) told.push(t);
    expect(told).toEqual(stepped.filter((t) => t >= entered));
    const runs = records.filter((m) => m.body.op === 'stepped');
    for (const m of runs) if (m.body.op === 'stepped') expect({ tick: m.tick, vesselId: m.vesselId, checksum: m.checksum }).toEqual({ tick: m.body.first + m.body.count, vesselId: '', checksum: null });
    // IN STAMP ORDER WITH THE OPERATIONS, a run joined between two sends: at most one record a pass.
    for (let i = 1; i < records.length; i++) expect(records[i]!.tick, `record ${i}`).toBeGreaterThanOrEqual(records[i - 1]!.tick);
    expect(runs.length).toBeLessThanOrEqual(passes);
    // ITS REPLICA, FOLLOWING THEM, IS THE ISLAND at every control tick it was compared at.
    expect(compared).toBeGreaterThan(20);
    rg.host.dispose();
  }, 120_000);
});

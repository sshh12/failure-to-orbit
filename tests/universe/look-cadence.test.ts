/**
 * THE CADENCE OF A HOST'S LOOK UNDER THE EXECUTOR (the directory seam, stage 4; `UniverseHost.lookDue`).
 *
 * The report to the directory, the reservations, formation and the range run at the CONTROL TICK (7.3; the
 * host's module comment: "the rule and its cadence, the control tick"): `UniverseHost.after` does them when an
 * advance lands on one, on a rails landing and at a pending merge tick. The executor (`run`) had a second road
 * to them, meant for an island formation had not looked at yet (a new island, one that arrived, one that was
 * held): "formation has not looked at THIS TICK". A stepped island stands at a tick formation has not looked at
 * after every step that does not land on a control tick, so under the executor it was looked at, and reported,
 * AFTER EVERY STEP: four reports a control tick where a session that steps its island itself (`LocalSession`)
 * makes one. Builder F8 counted the four; they are what one exchange per island per control tick is made of.
 *
 * Now the executor looks where formation has not looked SINCE THE LAST CONTROL TICK the island stood at or
 * passed. Counted here through the directory's side of a mirror (./portRig.ts), which sees every call.
 */
import { describe, expect, it } from 'vitest';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { controls } from '../unit/sim-island/helpers';
import { FERRY, hostRig } from './hostRig';
import { mirrorEnds } from './portRig';

describe('the look of a host under the executor is at the control tick', () => {
  it('an island that stops being integrated between two control ticks is looked at WHERE IT STANDS before it rests: the craft under thrust is taken out by the directory, and the island of the pilot who coasts beside it is reported at that tick', async () => {
    // (What the server's suite found of the first form of the cadence, tests/unit/server/shardCore.test.ts "NO SAMPLE
    // IS SILENT": a pilot's craft rolled back on its pad left its launch clamp alone in an island that then RESTED,
    // never looked at, until an input queued for the pilot fell due: the island was closed thirty ticks late and
    // the input was told dropped after it had been acknowledged.)
    const rg = await hostRig(undefined, { padDuties: false });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    const { islandId, island } = rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 0.05 }), sasHold: null });
    await rg.fly(1);
    expect(rg.host.islands.size).toBe(1);
    // To a tick between two control ticks, then the directory removes the craft that burns.
    for (let k = 0; k < 8 && island.tick % CONTROL_TICK_STEPS !== 1; k++) {
      rg.time.advance(9);
      rg.host.run({ upMs: rg.time.upMs() });
    }
    const left = island.tick;
    expect(left % CONTROL_TICK_STEPS).toBe(1);
    expect(rg.u.islands.get(islandId)!.tick).toBeLessThan(left);
    expect(rg.u.remove('alpha', 'expired', true)).toBe('removed');
    rg.host.settle();
    expect(island.members.map((m) => m.vessel.id)).toEqual(['beta']);
    expect(island.mustIntegrate()).toBe(false);
    // The next pass of the executor, one tick of the clock on: the island is looked at before it rests or lands,
    // and the directory holds it, and beta's row, where the island stands.
    rg.time.advance(9);
    rg.host.run({ upMs: rg.time.upMs() });
    expect(rg.host.islands.get(islandId)!.upkeepTick).toBe(island.tick);
    expect(rg.u.islands.get(islandId)!.tick).toBe(island.tick);
    expect(rg.u.row('beta')!.headTick).toBe(island.tick);
    rg.host.dispose();
  }, 60_000);

  it('two pilots under thrust in one island, four seconds of the executor: ONE report to the directory per control tick, and the island as the directory holds it stands at the island\'s tick at every one',
    async () => {
      const rg = await hostRig(undefined, { port: 'mirror', padDuties: false });
      rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
      rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
      const { islandId, island } = rg.seat('ann', 'alpha');
      rg.seat('bob', 'beta');
      await rg.fly(1);
      rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 0.05 }), sasHold: null });
      rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({ throttle: 0.05 }), sasHold: null });
      await rg.fly(1);
      expect(rg.host.islands.size).toBe(1);
      const calls = mirrorEnds(rg.host.u)!.endpoint.count.calls;
      const reports = (): number => calls.get('holder.report') ?? 0;
      const from = { tick: island.tick, reports: reports() };
      expect(from.tick % CONTROL_TICK_STEPS).toBe(0);
      let held = 0;
      await rg.fly(4, () => {
        // (A slice ends on a control tick: the directory holds the island where it stands.)
        if (rg.u.islands.get(islandId)!.tick === island.tick) held++;
      });
      const controlTicks = (island.tick - from.tick) / CONTROL_TICK_STEPS;
      expect(controlTicks).toBe(120);
      expect(held).toBe(40);
      expect(reports() - from.reports).toBe(controlTicks);
      rg.host.dispose();
    },
    60_000,
  );

  it('a craft that is seated between two control ticks: its island is looked at before it moves (formation takes the ship beside it in at that tick), then at the control ticks',
    async () => {
      const rg = await hostRig(undefined, { port: 'mirror', padDuties: false });
      rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
      rg.ship('parked', null, { x: 0, y: 200, z: 0 }, v3.zero(), FERRY);
      // (The live clock stands between two control ticks when the seat is taken.)
      rg.time.advance(1017);
      expect(rg.u.liveTick() % CONTROL_TICK_STEPS).not.toBe(0);
      const { islandId, island } = rg.seat('ann', 'alpha');
      const opened = island.tick;
      expect(opened % CONTROL_TICK_STEPS).toBe(2);
      rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 0.05 }), sasHold: null });
      const calls = mirrorEnds(rg.host.u)!.endpoint.count.calls;
      const before = calls.get('holder.report') ?? 0;
      // One tick of the clock, one pass of the executor: the island is looked at where it was opened, once, and
      // THEN stepped (the ship beside it is in its journal at the tick it was opened at), to a tick that is no control tick.
      rg.time.advance(9);
      rg.host.run({ upMs: rg.time.upMs() });
      expect(island.tick).toBe(opened + 1);
      expect((calls.get('holder.report') ?? 0) - before).toBe(1);
      expect(island.members.map((m) => m.vessel.id).sort()).toEqual(['alpha', 'parked']);
      const adds = rg.host.journalOf(islandId).filter((row) => row.kind === 'add');
      expect(adds.map((row) => row.tick)).toEqual([opened, opened]);
      // Three seconds on: a report at the control ticks it came to, and no other.
      const from = calls.get('holder.report') ?? 0;
      await rg.fly(3);
      const controlTicks = Math.floor(island.tick / CONTROL_TICK_STEPS) - Math.floor(opened / CONTROL_TICK_STEPS);
      expect(controlTicks).toBeGreaterThan(80);
      expect((calls.get('holder.report') ?? 0) - from).toBe(controlTicks);
      rg.host.dispose();
    },
    60_000,
  );
});

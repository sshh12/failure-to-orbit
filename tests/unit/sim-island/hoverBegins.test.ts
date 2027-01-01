/** Who presses Hover just over the ground, where the server watches what the craft could break: page and server steer it alike, so the server has nothing to put right on the page. */
import { expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp } from '@/sim/island';
import { tellStations } from '../../support/stations';
import { controls, input, islandAt, loadLibrary, PILOT, replicaAgrees, setup, stepBoth, type Unstamped } from './helpers';
import { lander, seen, siteOn } from './town';

it('a hover that begins just over the ground is flown alike by page and server, and the server corrects nothing', async () => {
  const s = setup(await loadLibrary());
  const site = siteOn(s, 'moon');
  for (const [height, down, after] of [[12, 4, 150], [8, 3, 60], [5, 2, 30]] as const) {
    const label = `${height} m up, sinking at ${down} m/s, pressed after ${after} ticks`;
    const island = islandAt(s, site.body);
    island.recordOps = true;
    island.compactOutcomes = true;
    const ship = lander(s, site, 0, 0, height, v3.new(0.5, 2, -down));
    island.add(ship, { pilot: PILOT, attended: true });
    const page = decodeIsland(s.deps, island.encode(), { mode: 'predict' });
    tellStations(s.defs, island, page, ship.id);
    const give = (i: Unstamped): void => {
      const said = input(island.tick, i);
      for (const one of [island, page]) expect(one.applyInput(said).accepted, label).toBe(true);
    };
    give({ kind: 'command', vesselId: ship.id, command: { kind: 'sas', on: true } });
    give({ kind: 'controls', vesselId: ship.id, controls: controls({ throttle: 0.2 }), sasHold: null });
    const hover = island.seatOf(PILOT)!.profile!.actions.findIndex((a) => a.does === 'assist');
    const pending: AppliedOp[] = [];
    const told: string[] = [];
    for (let k = 0; k < 4 * 120; k++) {
      if (k === after) {
        give({ kind: 'controls', vesselId: ship.id, controls: controls({ throttle: 0.5 }), sasHold: null });
        give({ kind: 'act', station: 1, action: hover, arg: { kind: 'number', value: 2 } });
      }
      for (const op of stepBoth(island, page, pending).server.ops) told.push(`+${k} ${op.body.op}`);
      if (island.tick % 4 === 0) expect(replicaAgrees(island, page), `${label}, +${k}`).toBeNull();
    }
    expect(told, label).toEqual([]);
    expect(v3.dist(seen(s, site, island, ship), seen(s, site, page, page.members[0]!.vessel)), label).toBe(0);
    expect(ship.sas.holdDir, `${label}: it hovers`).not.toBeNull();
  }
});

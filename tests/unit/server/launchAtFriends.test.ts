/** A rocket launched at the time of a friend who warps, or has gone back to the menu, on the real shard: it flies for as long as its pilot flies it. */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { Universe } from '@/universe/universe';
import { makeRig } from './rig';

const ORBIT = { bodyId: 'earth', periapsisAltitude: 1_200_000, apoapsisAltitude: 1_200_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 };

describe('a launch at the time of a friend', () => {
  it.each([['warps', false], ['warped, and has loaded her page anew and is in its menu', true]])('who %s: it climbs away from its pad, and the pad is free behind it', async (_who, inMenu) => {
    const rg = await makeRig(null, { rules: 'default' });
    const u = (rg.core as unknown as { dir: { u: Universe } }).dir.u;
    const tick = (accountId: string): number => Math.ceil(u.tickOf(u.clocks.get(u.pilots.get(accountId)!.clockId!)!));
    for (const [session, accountId, callsign] of [[1, 'acc-1', 'ANN'], [2, 'acc-2', 'DAN']] as const) rg.tell({ t: 'open', session, accountId, callsign, token: `tok-${session}`, resume: false });
    await rg.run(0.1);
    const made = await rg.seed({ form: 'vehicles', orbit: ORBIT, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-1', name: 'Orbiter' }] } as never);
    rg.client(1, { type: 'attach', reqId: 1, vesselId: (made.made[0] as { vesselId: string }).vesselId, clockId: null });
    await rg.run(1);
    rg.client(1, { type: 'time', cmdId: 1, tick: tick('acc-1'), request: { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(10) } });
    await rg.run(inMenu ? 20 : 5);
    if (inMenu) {
      rg.tell({ t: 'lost', session: 1, over: false });
      await rg.run(3);
      rg.tell({ t: 'open', session: 3, accountId: 'acc-1', callsign: 'ANN', token: 'tok-3', resume: false });
      await rg.run(3);
    }
    rg.client(2, { type: 'spawn', reqId: 5, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'clock', clockId: u.pilots.get('acc-1')!.clockId! }, name: 'Finch' } });
    await rg.run(4);
    const { vesselId } = u.pilots.get('acc-2')!;
    expect(vesselId).not.toBeNull();
    const throttle = (seq: number, throttle: number): void => rg.client(2, { type: 'input', samples: [{ seq, applyTick: tick('acc-2') + 16, sasHold: null, throttle, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    throttle(1, 0);
    await rg.run(2);
    throttle(2, 255);
    await rg.run(0.3);
    rg.client(2, { type: 'command', cmdId: 70, tick: tick('acc-2') + 16, command: { kind: 'stage' } });
    await rg.run(90);
    expect(u.pilots.get('acc-2')!.vesselId).toBe(vesselId);
    expect(u.vessels.get(vesselId!)).toMatchObject({ status: 'attended', pad: null });
  }, 300_000);
});

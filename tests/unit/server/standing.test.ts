/** The vehicles that a site keeps standing on its pads, as the pilots of a shard meet them. */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import { makeRig } from './rig';

type Relevant = Extract<ServerMessage, { type: 'relevantDelta' }>;

describe('a vehicle that a site keeps standing', () => {
  it('is shown from afar where it really stands, is boarded by whoever comes, and flies', async () => {
    const a = await makeRig(null, { rules: 'default' });
    const open = (session: number, id: string): void => a.tell({ t: 'open', session, accountId: `acc-${id}`, callsign: id.toUpperCase(), token: `tok-${id}`, resume: false });
    open(1, 'ann');
    await a.run(0.2);
    const standing = (await a.state()).rows.find((r) => r.pad === 'ka-lae/lc-9')!;
    expect(standing).toMatchObject({ status: 'passive', islandId: null });
    // Ann stands on the next pad, 1.5 km away: she is told of it, and no host has built it yet.
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'solstice-kestrel', site: 'ka-lae', pad: 'lc-3', slot: { kind: 'live' }, name: 'A' } });
    await a.run(1);
    expect(a.seat(1)!.result).toMatchObject({ ok: true });
    const shown = (): { altitude: number } =>
      (a.messages.get(1) ?? [])
        .filter((m): m is Relevant => m.type === 'relevantDelta')
        .flatMap((m) => m.changed)
        .filter((o) => o.vesselId === standing.id && o.landed)
        .at(-1)!.landed!;
    const fromAfar = shown().altitude;

    open(2, 'bob');
    a.client(2, { type: 'attach', reqId: 1, vesselId: standing.id, clockId: null });
    await a.run(2);
    expect(a.seat(2)!.result).toMatchObject({ ok: true, vesselId: standing.id });
    expect((await a.state()).rows.find((r) => r.id === standing.id)!.crafts[0]!.ownerId).toBe('acc-bob');
    // It did not jump when it was built.
    expect(Math.abs(shown().altitude - fromAfar)).toBeLessThan(0.5);
    const t0 = await a.liveTick();
    a.client(2, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(8);
    const pads = await a.ask<{ pads: { siteId: string; padId: string; range: string }[] }>('live');
    expect(pads.pads.find((p) => p.siteId === 'ka-lae' && p.padId === 'lc-9')!.range).toBe('hot');
  }, 120_000);

  it('costs nothing with nobody online: the shard rests, and no timer of the universe wakes it', async () => {
    const a = await makeRig(null, { rules: 'default', idleReleaseS: 20 });
    for (let i = 0; i < 8 && !a.core.resting; i++) await a.jump(30);
    const st = await a.state();
    expect(st.resting).toBe(true);
    expect(st.rows.filter((r) => r.pad !== null).length).toBeGreaterThan(0);
    expect(st.nextDueUpMs).toBeNull();
  });
});

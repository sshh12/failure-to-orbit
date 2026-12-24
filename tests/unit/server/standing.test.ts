/** What stands on the ground as the pilots of a shard meet it: the vehicles that a site keeps on its pads, and a ship over a restart. */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/wire';
import type { CensusAnswer } from '../../../server/link/messages';
import { loadLibrary } from '../session/fixtures';
import { makeRig, type Rig } from './rig';
import { board, input, launch, levers, press } from '../../support/words';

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
    a.client(1, launch(1, { vehicleId: 'solstice-kestrel', site: 'ka-lae', pad: 'lc-3', slot: { kind: 'live' }, name: 'A' }));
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
    a.client(2, board(1, standing.id));
    await a.run(2);
    expect(a.seat(2)!.result).toMatchObject({ ok: true, vesselId: standing.id });
    expect((await a.state()).rows.find((r) => r.id === standing.id)!.crafts[0]!.ownerId).toBe('acc-bob');
    // It did not jump when it was built.
    expect(Math.abs(shown().altitude - fromAfar)).toBeLessThan(0.5);
    const t0 = await a.liveTick();
    a.client(2, input(levers(1, t0 + 12, 255)), press(7, t0 + 12, { kind: 'stage' }));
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

describe('a ship on its pad', () => {
  it('is shown turned as it was after the server came back', async () => {
    const a = await makeRig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-ann', callsign: 'ANN', token: 'tok-ann', resume: false });
    a.client(1, launch(1, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' }));
    await a.run(3);
    const ship = (a.seat(1)!.result as { vesselId: string }).vesselId;
    const soi = (await loadLibrary()).sites['ka-lae']!.bodyId;
    /** How the public census shows it. */
    const attitude = async (r: Rig): Promise<{ x: number; y: number; z: number; w: number }> => {
      const { document } = await r.ask<CensusAnswer>('census', { soi });
      if (document?.type !== 'censusSnapshot') throw new Error('no census');
      return document.entries.find((e) => e.vesselId === ship)!.landed!.q;
    };
    const before = await attitude(a);
    const after = await attitude(await a.restart(5));
    for (const k of ['x', 'y', 'z', 'w'] as const) expect(after[k]).toBeCloseTo(before[k], 6);
  }, 120_000);
});

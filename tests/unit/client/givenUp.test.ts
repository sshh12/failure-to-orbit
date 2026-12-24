/** A ship its owner gives up from the menu, on the product's shard behind its gateway: the pad and the place in the list are free again. */
import { describe, expect, it } from 'vitest';
import type { CommandResult } from '@/core/contracts/controls';
import type { SeatResult } from '@/core/contracts/session';
import { library, type World } from '../../net/client/harness/world';
import type { ShardRig } from '../../net/client/harness/shard';
import { EGRET, KESTREL, meet } from './meetScene';

const LAUNCH = 'fleet-azimuth-pathfinder';

async function answer<T extends CommandResult | SeatResult>(world: World<ShardRig>, asked: Promise<T>): Promise<T> {
  let got: T | null = null;
  void asked.then((r) => (got = r));
  await world.run(20, () => got !== null);
  if (got === null) throw new Error('no answer in 20 s');
  return got;
}

describe('a ship given up from the menu', () => {
  it('is gone from the universe and from the list', async () => {
    const { world, ann, bob } = await meet(await library(), { ann: EGRET, bob: KESTREL }, { annsBoth: true });
    const { session } = ann.bot;
    const mine = (): string[] => session.stores.ships.get().map((s) => s.vesselId).sort();
    await world.run(3);
    expect(mine()).toEqual([ann.vesselId, bob.vesselId].sort());

    expect(await answer(world, session.universe.abandon(bob.craftId))).toMatchObject({ ok: true });
    await world.run(12);
    expect(mine()).toEqual([ann.vesselId]);
    expect(world.server.host.vesselOf(bob.vesselId)).toBeNull();
    expect(session.peek().vessels.map((v) => v.id)).toEqual([ann.vesselId]);
    expect(session.peek().activeVesselId).toBe(ann.vesselId);

    // The one they got up from last, which the picture still follows.
    expect(await answer(world, session.universe.detach())).toMatchObject({ ok: true });
    expect(await answer(world, session.universe.abandon(ann.craftId))).toMatchObject({ ok: true });
    await world.run(12);
    expect(mine()).toEqual([]);
    expect(session.peek().activeVesselId).toBeNull();
    expect(await answer(world, session.universe.abandon(ann.craftId))).toMatchObject({ ok: false });
  }, 60_000);

  it('may be the one its owner sits in, who can sit down in another', async () => {
    const { world, ann, bob } = await meet(await library(), { ann: EGRET, bob: KESTREL }, { annsBoth: true });
    const { session } = ann.bot;
    expect(await answer(world, session.universe.abandon(ann.craftId))).toMatchObject({ ok: true });
    await world.run(12);
    expect(session.stores.ships.get().map((s) => s.vesselId)).toEqual([bob.vesselId]);
    expect(session.peek().activeVesselId).toBeNull();
    expect(await answer(world, session.universe.attach(bob.vesselId))).toMatchObject({ ok: true });
    await world.run(3);
    expect(session.peek().activeVesselId).toBe(bob.vesselId);
  }, 60_000);

  it('leaves its pad free when it stood there ready', async () => {
    const defs = await library();
    const { world, ann } = await meet(defs, { ann: EGRET, bob: KESTREL });
    const { session } = ann.bot;
    const { vehicle, site, pad } = defs.scenarios[LAUNCH]!;
    const asked = { vehicleId: vehicle, site, pad: pad!, name: 'Ready', access: 'owner' as const };
    expect(await answer(world, session.universe.prepare(asked))).toMatchObject({ ok: true });
    await world.run(3);
    const ready = session.stores.ships.get().find((s) => s.name === 'Ready')!;
    expect(ready.expiry.rule).toBe('pads');
    expect(await answer(world, session.universe.prepare(asked))).toMatchObject({ ok: false });

    expect(await answer(world, session.universe.abandon(ready.craftId))).toMatchObject({ ok: true });
    await world.run(3);
    expect(session.stores.ships.get().map((s) => s.name)).not.toContain('Ready');
    expect(await answer(world, session.universe.prepare(asked))).toMatchObject({ ok: true });
  }, 60_000);
});

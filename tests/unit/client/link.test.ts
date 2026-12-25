/** The page's link before there is a game: signed in, told of the ships, a pad held; and flights that come aboard it later. Against the product's shard and gateway. */
import { describe, expect, it } from 'vitest';
import { ClientLink, createNetStores, ClientCensus } from '@/client/link';
import { NetSession } from '@/client/net';
import type { SeatResult } from '@/core/contracts/session';
import { createLoopbackPair } from '@/net';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { library, seeded, World } from '../../net/client/harness/world';

async function page(): Promise<{ world: World<ShardRig>; link: ClientLink; until(done: () => boolean, seconds?: number, session?: NetSession): Promise<void> }> {
  const world = await World.on({ scenario: 'qa-leo', defs: await library() }, makeShardRig);
  await world.server.start();
  const link = new ClientLink({
    connect: () => {
      const [here, there] = createLoopbackPair(world.scheduler);
      world.server.accept(there);
      return here;
    },
    identity: { accountId: 'ann', sign: () => Promise.resolve(new Uint8Array(64)) },
    build: world.server.build,
    defsHash: world.server.defsHash,
    scheduler: world.scheduler,
    random: seeded(3),
    stores: createNetStores(),
    census: new ClientCensus(),
  });
  link.start();
  return {
    world,
    link,
    async until(done, seconds = 5, session) {
      for (let t = 0; t < seconds && !done(); t += 1 / 60) {
        await world.run(1 / 60);
        await new Promise((resolve) => setImmediate(resolve));
        session?.advance(1 / 60);
      }
      expect(done()).toBe(true);
    },
  };
}

const launch = { vehicleId: 'solstice-kestrel', slot: { kind: 'live' as const }, name: 'Curlew' };

describe('the link alone', () => {
  it('signs in, launches, and says whose the ship on the pad is', async () => {
    const { world, link, until } = await page();
    await until(() => link.stores.link.get().state === 'online');
    const site = Object.values(world.defs.sites)[0]!;
    const pad = site.pads.find((p) => p.class === 'light')!;
    let seat: SeatResult | null = null;
    void link.universe.spawn({ ...launch, site: site.id, pad: pad.id }).then((r) => (seat = r));
    await until(() => seat !== null);
    expect(seat).toMatchObject({ ok: true });
    await until(() => link.stores.ships.get().some((s) => s.name === 'Curlew' && s.sessionState === 'flownHere'), 12);
    expect(link.sitsIn).toBe((seat as unknown as { vesselId: string }).vesselId);
  });

  it('launches with who owns the craft and who may take it, and what does not go up is refused with why', async () => {
    const { world, link, until } = await page();
    await until(() => link.stores.link.get().state === 'online');
    const site = Object.values(world.defs.sites)[0]!.id;
    const answers: SeatResult[] = [];
    void link.universe.spawn({ ...launch, site, pad: '', load: [{ bay: 'nowhere', vehicle: 'pickup' }] }).then((r) => answers.push(r));
    await until(() => answers.length === 1);
    expect(answers[0]).toMatchObject({ ok: false, reason: expect.stringContaining('nowhere') });
    void link.universe.spawn({ ...launch, site, pad: '', owner: 'bob' }).then((r) => answers.push(r));
    await until(() => answers.length === 2);
    expect(answers[1]).toMatchObject({ ok: false, reason: 'It can be yours or belong to a crew you are in' });
  });

  it('refuses what is asked of it after the end, with why', async () => {
    const { link, until } = await page();
    await until(() => link.stores.link.get().state === 'online');
    link.leave('The page closes');
    expect(await link.universe.attach('any')).toMatchObject({ ok: false, reason: 'The page closes' });
    expect(await link.universe.rename('any', 'Kite')).toEqual({ ok: false, reason: 'The page closes' });
  });
});

describe('a flight on the link', () => {
  it('that comes after the seat was taken has the ship, and the next flight has it again', async () => {
    const { world, link, until } = await page();
    const { vesselId } = await world.server.addScenarioCraft('qa-leo', 'ann', { seated: false });
    await until(() => link.stores.link.get().state === 'online');
    let seat: SeatResult | null = null;
    void link.universe.attach(vesselId).then((r) => (seat = r));
    await until(() => seat !== null);
    await world.run(1);

    const fly = async (): Promise<NetSession> => {
      const session = new NetSession({ link, defs: world.defs, terrain: world.clientTerrain() });
      let ready = false;
      void session.ready.then(() => (ready = true));
      await until(() => ready, 5, session);
      expect(session.snapshot().activeVesselId).toBe(vesselId);
      return session;
    };
    const first = await fly();
    const at = first.peek().time.liveTick;
    first.dispose();
    // The page goes back to the menu: the socket and the seat stay.
    expect(link.stores.link.get().state).toBe('online');
    const second = await fly();
    await until(() => second.peek().time.liveTick > at + 60, 3, second);
    second.dispose();
  }, 60_000);
});

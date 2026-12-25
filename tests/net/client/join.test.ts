/**
 * From the page to a held pad on a slow line (9 Mbit/s, 70 ms, nothing in the cache), against the product's shard behind
 * the product's gateway, on a virtual clock: the page's own link to the universe with what the line does to every
 * request of it. The page has no ground, no simulation and nothing to draw with.
 */
import { describe, expect, it } from 'vitest';
import { createUniverseLink, type UniverseLink } from '@/app/universeLink';
import { memoryStorage } from '@/client/identity';
import type { SeatResult } from '@/core/contracts/session';
import { AccountService } from '../../unit/client/accountService';
import { rigPlatform, until } from './harness/page';
import { makeShardRig } from './harness/shard';
import { library, World } from './harness/world';

const LINE = { rttMs: 70, bytesPerMs: 9e6 / 8 / 1000 };
/** The most the link's chunk may weigh on the wire (gzip). */
const SCRIPT_BYTES = 100_000;
/** Steps short enough to measure with. */
const FINE = { step: 0.005 };

describe('a page on a slow line', () => {
  it('is welcome within 1.3 s of its script, and a launch pressed 0.1 s later holds its pad', async () => {
    const world = await World.on({ scenario: 'qa-leo', defs: await library() }, makeShardRig);
    await world.server.start();
    const service = new AccountService();
    const storage = memoryStorage();
    const open = (): UniverseLink =>
      createUniverseLink({
        defs: { hash: world.server.defsHash, rules: world.defs.rules ?? {} },
        platform: rigPlatform(world, service, LINE, storage, () => expect.unreachable('the page is the newest')),
        reportError: (m) => expect.unreachable(m),
        onFlightEnd: () => undefined,
      });
    const online = (l: UniverseLink): boolean => l.stores.link.get().state === 'online' && l.identity.callsign() !== null;
    const first = open();
    await until(world, () => first.stores.link.get().state === 'online', 10);
    const created = first.identity.create('heron-1');
    await until(world, () => online(first), 10);
    await created;
    first.dispose();
    await world.run(1);

    const link = open();
    const welcome = SCRIPT_BYTES / LINE.bytesPerMs / 1000 + (await until(world, () => online(link), 5, FINE));
    expect(welcome).toBeLessThan(1.3);

    await world.run(0.1);
    const site = Object.values(world.defs.sites)[0]!;
    const pad = site.pads.find((p) => p.class === 'light')!;
    let seat: SeatResult | null = null;
    void link.universe.spawn({ vehicleId: 'solstice-kestrel', site: site.id, pad: pad.id, slot: { kind: 'live' }, name: 'Curlew' }).then((r) => (seat = r));
    const held = await until(world, () => seat !== null, 2, FINE);
    expect(held).toBeLessThan(0.5);
    expect(seat).toMatchObject({ ok: true });
    const { vesselId } = seat as unknown as { vesselId: string };
    expect(world.server.u.padStates(site.id).filter((p) => p.vesselId === vesselId && p.state !== 'free')).toHaveLength(1);
    // There is no flight on this page yet, and the ship waits on its pad.
    expect(link.session).toBeNull();
    await until(world, () => link.stores.ships.get().some((s) => s.vesselId === vesselId && s.sessionState === 'flownHere'), 12);
    link.dispose();
  });
});

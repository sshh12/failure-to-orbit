/** A player without a ship in the page's link to the shared universe (src/app/universeLink.ts): in at a place, and there again after the server was gone. */
import { afterEach, expect, it } from 'vitest';
import { createUniverseLink, type UniverseLink } from '@/app/universeLink';
import { memoryStorage } from '@/client/identity';
import { DEG } from '@/core/math/scalar';
import { hashLibrary } from '@/core/defs/hash';
import { v3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { createRegionHeights } from '@/terrain/region';
import type { FlightEnd } from '@/shell';
import { rigPlatform, until } from '../../net/client/harness/page';
import { ShardRig } from '../../net/client/harness/shard';
import { library, World } from '../../net/client/harness/world';
import { firmPlace, LateTiles } from '../../support/firmPlace';
import { LEVEL, yard } from '../../universe/yard';
import { AccountService } from '../client/accountService';

let link: UniverseLink | null = null;
afterEach(() => link?.dispose());

/** Somebody who has come in at a place, on a page that had the ground of it only after they asked. */
async function standing(keys = memoryStorage()) {
  const defs = yard(await library());
  const { bodyId, location } = defs.sites['yard']!;
  const service = new AccountService();
  const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [bodyId]: LEVEL } }, (context) => new ShardRig(context, service.accounts));
  await world.server.start();
  const region = createRegionHeights(new LateTiles(defs, () => LEVEL).terrain, defs);
  const ends: FlightEnd[] = [];
  const page = createUniverseLink({ defs: { hash: hashLibrary(defs), rules: defs.rules! }, platform: rigPlatform(world, service, null, keys), reportError: (m) => expect.unreachable(m), onFlightEnd: (e) => ends.push(e) });
  link = page;
  void page.flightReady({ defs, terrain: region.terrain, ground: { sets: [], bakeOf: () => Promise.resolve(null) } });
  let shown: UniverseLink['session'] = null;
  const each = (): void => {
    page.advance(1 / 30);
    shown?.advance(1 / 30);
    shown?.snapshot();
  };
  const online = (): boolean => page.stores.link.get().state === 'online';
  await until(world, online, 5, { each });
  const created = page.identity.create('heron-1');
  await until(world, () => page.identity.callsign() !== null && online() && page.session !== null, 5, { each });
  await created;

  let said: unknown = null;
  void page.universe.enter({ kind: 'place', place: 'quay' }).then((r) => (said = r));
  await until(world, () => said !== null, 5, { each });
  expect(said).toMatchObject({ ok: true, craft: null });
  page.fly({ vesselId: null, name: 'quay' });
  for (const end = world.scheduler.now() + 3000; world.scheduler.now() < end; ) {
    await world.run(0.1);
    each();
  }
  expect(page.seatedIn(null)).toBeNull();

  region.standOn(firmPlace(defs, bodyId, dirFromLatLon(location.latDeg * DEG, location.lonDeg * DEG), () => LEVEL));
  await until(world, () => page.seatedIn(null) !== null, 2, { each });
  const show = (session: UniverseLink['session']): void => page.shown((shown = session));
  show(page.session);
  return { world, service, defs, page, show, ends, each, online, account: service.tables.account[0]!.id };
}

/** The server is gone for longer than a session is kept: it is another one that finds them there. `back`: done before anybody can reach it again. */
async function goneAWhile({ world, each, online }: Awaited<ReturnType<typeof standing>>, back: () => void = () => undefined): Promise<void> {
  world.server.kill();
  world.server.reachable = false;
  await world.server.revive(true);
  await until(world, () => !online(), 10, { each });
  await world.run(world.rules.disconnect.reconnectGrace + 30);
  back();
  world.server.reachable = true;
  await until(world, online, 60, { each });
  for (const end = world.scheduler.now() + 3000; world.scheduler.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    await world.run(0.1);
    each();
  }
}

it('somebody is in as soon as the ground of their place is there, and stands there again when the server comes back', async () => {
  const s = await standing();
  const { world, page, ends, account } = s;
  const where = world.server.u.present!.whereIs(account)!;
  await goneAWhile(s);
  expect(ends).toEqual([]);
  expect(page.seatedIn(null)).not.toBeNull();
  expect(page.session!.snapshot().viewer).toMatchObject({ station: null, person: { mode: 'stand' } });
  expect(world.server.u.present!.whereIs(account)!.p).toEqual(where.p);
}, 60_000);

it('somebody who cannot be let in again is told that and why, and nothing of a ship that flew on', async () => {
  const s = await standing();
  const { u } = s.world.server;
  await goneAWhile(s, () => void s.world.server.u.account(s.account).cooldowns.set('enter', s.world.server.u.up + 3_600_000));
  expect(s.world.server.u).not.toBe(u);
  expect(s.ends).toEqual([{ cause: 'notLetIn', craftName: 'quay', reason: expect.stringContaining('You came in a moment ago') }]);
}, 60_000);

it('whoever had got up from their ship and cannot be let in again hears nothing of a ship that flew on either', async () => {
  const s = await standing();
  s.page.fly({ vesselId: 'kite', name: 'Kite' });
  await goneAWhile(s, () => void s.world.server.u.account(s.account).cooldowns.set('enter', s.world.server.u.up + 3_600_000));
  expect(s.ends).toEqual([{ cause: 'notLetIn', craftName: null, reason: expect.stringContaining('You came in a moment ago') }]);
}, 60_000);

it.each([null, 'kite'])('whoever is on their feet when another tab takes over is not told that it flies what they have no seat in (came in with %s)', async (vesselId) => {
  const keys = memoryStorage();
  const { world, service, defs, page, ends, each } = await standing(keys);
  page.fly({ vesselId, name: 'quay' });
  const other = createUniverseLink({ defs: { hash: hashLibrary(defs), rules: defs.rules! }, platform: rigPlatform(world, service, null, keys), reportError: (m) => expect.unreachable(m), onFlightEnd: () => undefined });
  await until(world, () => ends.length > 0, 10, { each });
  other.dispose();
  expect(ends).toEqual([{ cause: 'takenOver', craftName: null, reason: null }]);
}, 60_000);

it('somebody who only looks on for a while sees a ship of theirs from outside, and comes in again where they were', async () => {
  const s = await standing();
  const { world, page, show, ends, each, online, account } = s;
  const where = world.server.u.present!.whereIs(account)!;
  const { vesselId } = await world.server.addScenarioCraft('qa-leo', account, { seated: false });
  void page.universe.detach();
  page.fly(null);
  show(null);
  const before = page.session;
  page.watch();
  await until(world, () => online() && page.seatedIn(null) !== null, 5, { each });
  const view = page.session!;
  expect(view).not.toBe(before);
  show(view);
  view.look({ mode: 'follow', craft: vesselId });
  await until(world, () => view.snapshot().followedVesselId === vesselId, 5, { each });
  expect(view.snapshot().viewer).toMatchObject({ mode: 'follow', person: null, station: null });

  show(null);
  page.takeBack();
  await until(world, () => online() && page.session !== null && page.session !== view, 5, { each });
  let said: unknown = null;
  void page.universe.enter({ kind: 'last' }).then((r) => (said = r));
  await until(world, () => said !== null, 5, { each });
  expect(said).toMatchObject({ ok: true });
  page.fly({ vesselId: null, name: 'quay' });
  await until(world, () => page.seatedIn(null) !== null, 5, { each });
  expect(page.session!.snapshot().viewer).toMatchObject({ person: { mode: 'stand' } });
  expect(v3.dist(world.server.u.present!.whereIs(account)!.p, where.p)).toBeLessThan(1);
  expect(ends).toEqual([]);
}, 60_000);

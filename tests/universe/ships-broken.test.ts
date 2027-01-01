/**
 * WHAT BECOMES OF A SHIP THAT IS HIT, FALLS OR PARTS, AS ITS OWNER AND THE FEED ARE TOLD IT: on real islands, the
 * directory's rows and the messages looked at as a player's page has them.
 */
import { describe, expect, it } from 'vitest';
import { homeBodyId } from '@/core/defs/home';
import type { FeedEvent } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, assemblyId, seededCraftIds } from '@/sim/vessel';
import { armPort } from '@/sim/modules/dockingPortState';
import { CensusBook, HostMessages, shipsOf } from '@/universe/messages';
import { FERRY_PORT, STATION_PORT, TANDEM, tandemLibrary } from '../unit/docking/dockSession';
import { EPOCH, TPS, world } from './fixtures';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';
import { rigWithMessages } from './replica';

/** The lines of the feed since the last look, as an account's page has them. */
const linesOf = (messages: HostMessages, accountId: string): readonly FeedEvent[] => messages.feedOf(accountId)?.events ?? [];
const textOf = (messages: HostMessages, accountId: string): string[] => linesOf(messages, accountId).map((l) => l.text);
const lost = (rg: HostRig, accountId: string): [string, string][] => rg.u.removedWhileAway(accountId).map((r) => [r.name, r.reason]);

/** Every vessel the directory has in an island is a member of that island, and the other way round. */
function rowsAreMembers(rg: HostRig): boolean {
  return [...rg.host.islands.values()].every((h) => [...(rg.u.islands.get(h.id)?.vessels ?? [])].sort().join(' ') === h.island.members.map((m) => m.vessel.id).sort().join(' '));
}

/** Ann's ship, parked with nobody aboard, and Bob in his own on a course through it. */
async function struck(rg: HostRig, stagesFired: number, speed: number): Promise<void> {
  rg.ship('hers', 'ann', v3.zero(), v3.zero(), stagesFired).rec.crafts[0]!.name = 'Hers';
  rg.ship('his', 'bob', { x: 0, y: speed * 2, z: 0 }, { x: 0, y: -speed, z: 0 }).rec.crafts[0]!.name = 'His';
  rg.seat('bob', 'his');
  await rg.fly(4);
  expect(rg.events.some((e) => e.type === 'collision')).toBe(true);
}

/** The mated pair of the docking suites, Ann's ferry on Bob's station, entered with nobody aboard. */
async function pairRig(r: { x: number; y: number; z: number }, v: { x: number; y: number; z: number }): Promise<{ rg: HostRig; id: string; home: string }> {
  const { defs, system } = await world();
  const { lib } = tandemLibrary(defs, 'station', 0);
  const rg = await hostRig(undefined, { padDuties: false, recordOps: true }, { defs: lib, system, epochTick: EPOCH });
  const home = homeBodyId(lib);
  const ids = seededCraftIds();
  const pair = assembleVessel(lib, TANDEM, { stagesAlreadyFired: 1, craft: { craftId: ids.next(TANDEM), joinedTick: rg.u.liveTick(), ids } });
  pair.id = assemblyId(pair.crafts[0]!.craftId, pair.crafts[1]!.craftId, rg.u.liveTick());
  Object.assign(pair.crafts[0]!, { ownerId: 'ann', name: 'Ferry' });
  Object.assign(pair.crafts[1]!, { ownerId: 'bob', name: 'Station' });
  Object.assign(pair, { r, v, q: quat.identity(), w: v3.zero(), hold: null, surface: 'none' });
  for (const port of [FERRY_PORT, STATION_PORT]) armPort(pair, pair.parts.findIndex((p) => p.instanceId === port), true);
  for (const a of ['ann', 'bob']) rg.u.account(a);
  rg.host.enter(pair, home, rg.u.liveTick());
  return { rg, id: pair.id, home };
}

describe('a parked ship that another craft hits', () => {
  it('destroyed: its owner and the feed are told of a collision, once, whatever rule takes the wreck away later; the pilot who was aboard his own saw it', async () => {
    const { rg, feed } = await rigWithMessages();
    await struck(rg, CAPSULE, 60);
    expect(lost(rg, 'ann')).toEqual([['Hers', 'collision']]);
    expect(lost(rg, 'bob')).toEqual([]);
    const told = textOf(feed, 'bob');
    expect(told[0]).toMatch(/^(Hers collided with His|His collided with Hers) at 60\.0 m\/s$/);
    expect(told.slice(1).sort()).toEqual([`${rg.u.callsignOf('ann')}'s Hers was destroyed in a collision`, `${rg.u.callsignOf('bob')}'s His was destroyed in a collision`].sort());
    // Whoever looks from outside is shown what floats there as wreckage too.
    const shown = new CensusBook(rg.u, 4, 8).snapshot(rg.earth).entries;
    // (Which of the two was ground up wholly in the other is the collision's business.)
    const floats = shown.filter((e) => e.craftIds.includes('hers') || e.craftIds.includes('his'));
    expect(floats.length).toBeGreaterThan(0);
    expect(floats.filter((e) => e.kind !== 'debris')).toEqual([]);
    // The pieces outlive the lifetime of a fragment.
    await rg.fly(rg.u.rules.contact.fragmentLifetime + 5);
    expect(lost(rg, 'ann')).toEqual([['Hers', 'collision']]);
    expect(shipsOf(rg.host, 'ann').ships).toEqual([]);
    expect(textOf(feed, 'bob').filter((t) => !t.includes('collided'))).toEqual([]);
    rg.host.dispose();
  });

  it('broken, but still to be flown: it is in My Ships with what broke it and when, after a restart too, until its owner sits in it', async () => {
    const rg = await hostRig();
    await struck(rg, FERRY, 60);
    const hers = () => shipsOf(rg.host, 'ann').ships.map((s) => [s.name, s.damaged?.cause ?? null]);
    expect(lost(rg, 'ann')).toEqual([]);
    expect(hers()).toEqual([['Hers', 'collision']]);
    const at = shipsOf(rg.host, 'ann').ships[0]!.damaged!.wallMs;
    expect(rg.time.wallMs() - at).toBeGreaterThan(0);
    expect(rg.time.wallMs() - at).toBeLessThan(4000);
    await rg.restore();
    expect(shipsOf(rg.host, 'ann').ships[0]!.damaged).toEqual({ cause: 'collision', wallMs: at });
    rg.seat('ann', 'hers');
    expect(hers()).toEqual([['Hers', null]]);
    rg.u.leave('ann');
    expect(hers()).toEqual([['Hers', null]]);
    rg.host.dispose();
  });
});

describe('two docked ships', () => {
  it('that fall into the air with nobody aboard: each owner is told of the end of her own, and nothing of the pair is left to fly', async () => {
    const { defs, system } = await world();
    const home = system.body(homeBodyId(defs));
    const { rg } = await pairRig({ x: home.radius + home.def.atmosphere!.simTop + 2000, y: 0, z: 0 }, { x: -400, y: 7700, z: 0 });
    for (let s = 0; s < 400 && (lost(rg, 'ann').length === 0 || lost(rg, 'bob').length === 0); s++) {
      await rg.fly(1);
      expect(rowsAreMembers(rg)).toBe(true);
    }
    expect(lost(rg, 'ann').map(([name]) => name)).toEqual(['Ferry']);
    expect(lost(rg, 'bob')).toEqual([['Station', 'burnedUp']]);
    for (const owner of ['ann', 'bob']) expect(shipsOf(rg.host, owner).ships).toEqual([]);
    rg.host.dispose();
  });

  it('that undock: the feed says which left which, and names both owners', async () => {
    const { defs, system } = await world();
    const body = system.body(homeBodyId(defs));
    const r = body.radius + 400_000;
    const { rg, id } = await pairRig({ x: r, y: 0, z: 0 }, { x: 0, y: Math.sqrt(body.mu / r), z: 0 });
    const feed = new HostMessages(rg.host);
    rg.seat('ann', id);
    rg.u.connect('bob', 'BOB');
    const port = rg.host.vesselOf(id)!.vessel.parts.find((p) => p.instanceId === FERRY_PORT)!;
    const ferry = rg.host.vesselOf(id)!.vessel.crafts[port.craft]!.craftId;
    rg.host.input('ann', { kind: 'command', vesselId: id, command: { kind: 'undock', portId: `${ferry}/${FERRY_PORT}` } }, rg.u.liveTick() + TPS / 4);
    await rg.fly(1);
    const lines = linesOf(feed, 'ann');
    expect(lines.map((l) => l.text)).toEqual([expect.stringMatching(/^(Ferry undocked from Station|Station undocked from Ferry)$/)]);
    expect([...lines[0]!.callsigns].sort()).toEqual(['ANN', 'BOB']);
    expect(shipsOf(rg.host, 'ann').ships.map((s) => s.name)).toEqual(['Ferry']);
    expect(shipsOf(rg.host, 'bob').ships.map((s) => s.name)).toEqual(['Station']);
    rg.host.dispose();
  });
});

describe('a ship that comes down too hard', () => {
  it('is told as destroyed, never as landed, though pieces of it are left on the ground', async () => {
    const { rg, feed } = await rigWithMessages();
    // 300 m over the ground and falling at 60 m/s, with no speed along it.
    const low = rg.leo - 400_000 + 300;
    const along = v3.cross(rg.system.spin(rg.earth), { x: low, y: 0, z: 0 });
    rg.ship('s', 'ann', { x: low - rg.leo, y: 0, z: 0 }, v3.add(along, { x: -60, y: -Math.sqrt(rg.mu / rg.leo), z: 0 }), FERRY).rec.crafts[0]!.name = 'Hers';
    rg.seat('ann', 's');
    await rg.fly(20);
    const told = textOf(feed, 'ann');
    expect(rg.events.some((e) => e.type === 'touchdown')).toBe(true);
    expect(told).toEqual([`${rg.u.callsignOf('ann')}'s Hers was destroyed on impact`]);
    rg.host.dispose();
  });
});

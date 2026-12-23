/**
 * TWO PLAYERS DOCK ON THE REAL SERVER: two accounts, each with the link and the session a page flies with (`bots/player.ts`)
 * over a WebSocket of its own, in two ships the operator's seeding put 25 m apart on one orbit.
 *
 *   npm run stack -- --fresh -- npm run test:net -- tests/net/server/dock.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fliesIn, still, waits } from '../../../bots/pilots';
import { Player } from '../../../bots/player';
import { connectPlayer, wallClock } from '../../../bots/socket';
import { gameServer } from '../../../bots/world';
import { KESTREL, PELICAN } from '../../unit/client/meetScene';
import { ops, seed } from './script';
import { control, servedCommit, until } from './stack';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-dock-'));
const clock = wallClock();
let defs: DefLibrary;
let ann: Player;
let bob: Player;
let craft: { ann: string; bob: string };
let ship = '';

beforeAll(async () => {
  servedCommit();
  await until('the game process active', async () => (await ops().catch(() => null))?.state === 'active', 60_000, 200);
  const server = gameServer(process.env.STACK_URL!, path.join(dir, 'cache'));
  defs = await server.definitions();
  const arrive = async (callsign: string): Promise<Player> => {
    const p = new Player(await connectPlayer({ server, keyFile: path.join(dir, `${callsign}.json`), callsign: () => callsign, report: (m) => console.log(`${callsign}: ${m}`) }), clock);
    await p.arrived();
    return p;
  };
  [ann, bob] = [await arrive('HERON-7'), await arrive('TERN-8')];
  const orbit = (trueAnomalyDeg: number) => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });
  const ships = await seed([
    { form: 'vehicles', orbit: orbit(0), crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId: ann.link.accountId, name: 'Heron' }] },
    { form: 'vehicles', orbit: orbit((25 / (defs.bodies['earth']!.radius + 400_000)) * (180 / Math.PI)), crafts: [{ vehicleId: PELICAN.vehicleId, stagesAlreadyFired: PELICAN.stagesAlreadyFired, ownerId: bob.link.accountId, name: 'Tern' }] },
  ]);
  craft = { ann: ships[0]!.craftIds[0]!, bob: ships[1]!.craftIds[0]! };
  for (const [p, id] of [[ann, craft.ann], [bob, craft.bob]] as const) {
    await p.until('the seeded ship among the own', () => p.shipOf(id) !== undefined, 30);
    await p.board(id);
  }
}, 180_000);

afterAll(async () => {
  await Promise.all([ann, bob].map((p) => p?.link.close(false)));
  clock.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const both = (what: string, test: () => boolean, timeoutS: number): Promise<void> => ann.until(what, () => bob.link.stuck !== null || test(), timeoutS).then(() => expect(bob.link.stuck).toBeNull());

it('one flies in and docks: both sit in one ship under one helm', async () => {
  const ports = { ann: `${craft.ann}/${KESTREL.nose}`, bob: `${craft.bob}/${PELICAN.nose}` };
  const flight = fliesIn(defs, ports.ann, ports.bob);
  ann.hand = flight.hand;
  bob.hand = waits(ports.bob, ports.ann);
  await both('the hard dock', () => flight.pilot.done || flight.pilot.failure !== null, 300);
  expect(flight.pilot.failure).toBeNull();
  await both('one ship in both pages', () => ann.ship !== undefined && ann.ship.id === bob.ship?.id && ann.ship.links.length === 1 && bob.ship.links.length === 1, 10);
  ann.hand = bob.hand = still;
  ship = ann.ship!.id;
  expect([ann.told('docked'), bob.told('docked')]).toEqual([1, 1]);
  expect(ann.ship!.helm).toEqual(bob.ship!.helm);
  expect(ann.ship!.helm.callsign).toBe('TERN-8');
  expect(ann.link.session!.commands.setSasEnabled(false)).toEqual({ ok: false, reason: 'TERN-8 has the helm' });
}, 330_000);

it('the server is stopped and started while they are docked: both come back to the one ship', async () => {
  await control('stop', 'game');
  await both('both have lost the server', () => !ann.online && !bob.online, 30);
  await control('start', 'game');
  await both('both back', () => ann.online && bob.online && ann.ship?.id === ship && bob.ship?.id === ship, 120);
  expect(ann.ship!.links).toHaveLength(1);
  expect(ann.ship!.crafts.map((c) => c.ownerCallsign).sort()).toEqual(['HERON-7', 'TERN-8']);
  expect(bob.ship!.helm.callsign).toBe('TERN-8');
}, 180_000);

it('the pilot at the helm leaves and comes back; then the guest undocks, and each flies the own ship', async () => {
  await bob.leaveSeat();
  await both('the helm is hers', () => ann.ship?.helm.callsign === 'HERON-7', 10);
  await bob.board(craft.bob);
  expect(bob.ship?.id).toBe(ship);
  expect(bob.link.session!.commands.undock!(`${craft.bob}/${PELICAN.nose}`).ok).toBe(true);
  await both('two ships again', () => ann.ship?.crafts.map((c) => c.id).join() === craft.ann && bob.ship?.crafts.map((c) => c.id).join() === craft.bob, 15);
  expect([ann.ship!.helm.callsign, bob.ship!.helm.callsign]).toEqual(['HERON-7', 'TERN-8']);
  for (const p of [ann, bob]) expect(p.link.session!.commands.setSasMode('prograde').ok).toBe(true);
  await both('both steer', () => [ann, bob].every((p) => p.link.session!.peek().readouts.sasMode === 'prograde'), 5);
}, 90_000);

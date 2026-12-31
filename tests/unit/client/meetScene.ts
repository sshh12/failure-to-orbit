/**
 * TWO FRIENDS IN ORBIT: two fleet craft of two accounts, each with its own pilot behind its own link, a few tens of
 * metres apart on one low orbit, on the product's shard behind the product's gateway (`ShardRig`). Each pilot does what a
 * person at the keyboard does: arms the own port, turns the nose to the other, flies in by the docking instrument.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import { DEG } from '@/core/math/scalar';
import { goneFrom, personId, seatGiven, sitAt } from '@/universe/persons';
import { newPilot } from '@/universe/principal';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { profileOf, World, type Bot, type ProfileName } from '../../net/client/harness/world';

export { fliesIn, own, portState, STILL, waits } from '../../../bots/pilots';

/** A fleet craft as it flies in orbit: how many of its stages are behind it, and the port on its nose. */
export interface ShipKind {
  vehicleId: string;
  stagesAlreadyFired: number;
  nose: string;
}
export const KESTREL: ShipKind = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, nose: 'sc-port' };
export const PELICAN: ShipKind = { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, nose: 'sc-nose-port' };
export const EGRET: ShipKind = { vehicleId: 'meridian-egret', stagesAlreadyFired: 6, nose: 'sc-port' };

export interface Friend {
  bot: Bot;
  /** The craft's own id: the vessel's while it flies alone. */
  craftId: string;
  vesselId: string;
  /** The part key of the port on its nose. */
  port: string;
}

export interface Meeting {
  world: World<ShardRig>;
  ann: Friend;
  bob: Friend;
}

const HOME = 'earth';
const ALTITUDE = 400_000;

export interface MeetOptions {
  /** Metres along the orbit from Ann's ship forward to Bob's (default 40). */
  gap?: number;
  /** Instead of `gap`: their orbits cross, and they meet there this many seconds after they are placed, at this speed, m/s. */
  crossing?: { speed: number; seconds: number };
  /** Bob's ship is Ann's, and nobody sits in it. */
  annsBoth?: boolean;
  link?: ProfileName;
  rules?: UniverseRules;
}

export async function meet(defs: DefLibrary, ships: { ann: ShipKind; bob: ShipKind }, o: MeetOptions = {}): Promise<Meeting> {
  const world = await World.on({ scenario: 'qa-leo', defs, rules: { ...(o.rules ?? DEFAULT_UNIVERSE_RULES), enter: defs.rules!['default']!.enter! } }, makeShardRig);
  await world.server.start();
  const home = defs.bodies[HOME]!;
  const radius = home.radius + ALTITUDE;
  const speed = Math.sqrt(home.mu / radius);
  const x = o.crossing;
  // (Two circular orbits of one height cross at the node: tilted against each other by the speed they meet at.)
  const orbit = (along: number, tiltDeg: number) => ({ bodyId: HOME, periapsisAltitude: ALTITUDE, apoapsisAltitude: ALTITUDE, inclinationDeg: 28.5 + tiltDeg, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: along / radius / DEG });
  const annsOrbit = orbit(x ? -speed * x.seconds : 0, 0);
  const bobsOrbit = orbit(x ? -speed * x.seconds : (o.gap ?? 40), x ? x.speed / speed / DEG : 0);
  for (const id of ['ann', 'bob']) world.server.u.account(id);
  const answer = await world.server.seed(
    { form: 'vehicles', orbit: annsOrbit, crafts: [{ vehicleId: ships.ann.vehicleId, stagesAlreadyFired: ships.ann.stagesAlreadyFired, ownerId: 'ann', name: 'Heron' }] },
    { form: 'vehicles', orbit: bobsOrbit, crafts: [{ vehicleId: ships.bob.vehicleId, stagesAlreadyFired: ships.bob.stagesAlreadyFired, ownerId: o.annsBoth ? 'ann' : 'bob', name: 'Tern' }] },
  );
  const friends = answer.made.map((m, i) => {
    if (!m.ok) throw new Error(m.error);
    return { vesselId: m.vesselId, craftId: m.craftIds[0]!, port: `${m.craftIds[0]!}/${(i === 0 ? ships.ann : ships.bob).nose}` };
  });
  // They sat in them when they were last here: into a cabin that one can walk to nobody gets from afar.
  const { u } = world.server;
  for (const [i, id] of (o.annsBoth ? ['ann'] : ['ann', 'bob']).entries()) {
    const pilot = newPilot(u, { principal: id, accountId: id, kind: 'session', person: personId(id) }, '');
    const { craftId } = friends[i]!;
    sitAt(u, pilot, seatGiven(u, craftId, id), craftId, u.live.id, u.liveTick());
    goneFrom(u, pilot);
  }
  const ann = { bot: world.addBot('ann', profileOf(o.link ?? 'rtt150', 3)), ...friends[0]! };
  const bob = { bot: world.addBot('bob', profileOf(o.link ?? 'rtt150', 4)), ...friends[1]! };
  await world.seat(ann.bot, ann.vesselId);
  if (!o.annsBoth) await world.seat(bob.bot, bob.vesselId);
  return { world, ann, bob };
}

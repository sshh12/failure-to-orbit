/**
 * TWO FRIENDS IN ORBIT: two fleet craft of two accounts, each with its own pilot behind its own link, a few tens of
 * metres apart on one low orbit, on the product's shard behind the product's gateway (`ShardRig`). Each pilot does what a
 * person at the keyboard does: arms the own port, turns the nose to the other, flies in by the docking instrument.
 */
import type { PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { DockingPortState, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { UniverseRules } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { createDockingPilot, type DockingPilot, type DockingPilotOptions } from '@/pilot';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { profileOf, World, type Bot, type BotPilot, type ProfileName } from '../../net/client/harness/world';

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
  const world = await World.on({ scenario: 'qa-leo', defs, ...(o.rules ? { rules: o.rules } : {}) }, makeShardRig);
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
  const ann = { bot: world.addBot('ann', profileOf(o.link ?? 'rtt150', 3)), ...friends[0]! };
  const bob = { bot: world.addBot('bob', profileOf(o.link ?? 'rtt150', 4)), ...friends[1]! };
  await world.seat(ann.bot, ann.vesselId);
  if (!o.annsBoth) await world.seat(bob.bot, bob.vesselId);
  return { world, ann, bob };
}

export const own = (s: SimSnapshot): VesselSnapshot | undefined => s.vessels.find((v) => v.id === s.activeVesselId);
export const holding = (s: SimSnapshot, partKey: string): VesselSnapshot | undefined => s.vessels.find((v) => v.parts.some((p) => `${p.craftId}/${p.instanceId}` === partKey));
export const portState = (s: SimSnapshot, partKey: string): DockingPortState | undefined =>
  holding(s, partKey)
    ?.parts.find((p) => `${p.craftId}/${p.instanceId}` === partKey)
    ?.modules.find((m): m is DockingPortState => m.type === 'dockingPort');

/** The friend has turned the nose to this pilot's ship and holds it there (parallel to hers: near by, a little beside her). */
function facesMe(s: SimSnapshot, friend: Pick<Friend, 'port'>): boolean {
  const other = holding(s, friend.port);
  const mine = own(s);
  if (!other || !mine) return false;
  const nose = quat.rotate(other.q, { x: 0, y: 1, z: 0 });
  return v3.dot(nose, v3.normalize(v3.sub(mine.r, other.r))) > Math.cos(10 * DEG) && v3.len(other.w) < 0.1 * DEG;
}

export const STILL = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };

/** The one who waits: her port armed, her nose on the friend's port, hands off the levers. */
export function waits(me: Pick<Friend, 'port'>, friend: Pick<Friend, 'port'>): BotPilot {
  let ready = false;
  return (s, commands) => {
    const other = holding(s, friend.port);
    const mine = own(s);
    if (!ready && other && mine && other.id !== mine.id) {
      ready = commands.setSasEnabled(true).ok && commands.setRcsEnabled(true).ok && commands.setControlPoint!(me.port).ok && commands.armPort!(me.port, true).ok && commands.setTarget({ kind: 'port', vesselId: other.id, portId: friend.port }).ok;
    } else if (ready && portState(s, me.port)?.state === 'ready' && s.readouts.sasMode !== 'portAlign') commands.setSasMode('portAlign');
    return STILL;
  };
}

/** The one who flies in: the friend's port targeted, then the docking pilot, which stays docked. */
export function fliesIn(defs: DefLibrary, me: Pick<Friend, 'port'>, friend: Pick<Friend, 'port'>, o: Partial<DockingPilotOptions> = {}): { pilot: DockingPilot; bot: BotPilot } {
  const pilot = createDockingPilot(defs, defs.scenarios['qa-leo']!, { ownPort: me.port, stay: null, ...o });
  let prevUt: number | null = null;
  const target = (s: SimSnapshot, commands: PlayerCommands): boolean => {
    const other = holding(s, friend.port);
    if (!other || other.id === s.activeVesselId) return false;
    if (s.readouts.target?.ref.kind === 'port') return true;
    commands.setTarget({ kind: 'port', vesselId: other.id, portId: friend.port });
    return false;
  };
  return {
    pilot,
    bot: (s, commands) => {
      if (pilot.done || pilot.failure !== null) return STILL;
      if (prevUt === null) {
        if (!target(s, commands) || !portState(s, friend.port)?.armed || !facesMe(s, friend)) return STILL;
        prevUt = s.simUt;
      }
      const c = pilot.update(s, commands, s.simUt - prevUt);
      prevUt = s.simUt;
      return c;
    },
  };
}

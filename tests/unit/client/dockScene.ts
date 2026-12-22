/**
 * THE TWO-PILOT DOCKING SCENE OVER THE WIRE (moved here from docking.test.ts by builder 18, so that the seat sweep of review 2's
 * finding 1, seatSweep.test.ts, flies the very scene and pilot docking.test.ts flies): the mated pair of
 * tests/unit/docking/dockSession.ts on the harness's server or the product's shard rig (`NET_SERVER=rig`), and the scripted
 * pilot that undocks, backs away, rolls, comes back and is captured into a hard dock with no target SAS mode.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import type { DockingPortState, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { armTargetPort, FERRY_PORT, STATION_PORT, tandemLibrary } from '../docking/dockSession';
import type { InProcessServer } from '../../net/client/harness/server';
import { makeShardRig } from '../../net/client/harness/shard';
import { profileOf, World, type Bot, type ProfileName, type WorldServer } from '../../net/client/harness/world';

/**
 * `NET_SERVER=rig` (builder 16, the lead's item 3): the scene is flown against THE PRODUCT'S SHARD BEHIND THE PRODUCT'S GATEWAY
 * (tests/net/client/harness/shard.ts) instead of the harness's own server; unset, the harness's.
 */
export const ON_RIG = process.env['NET_SERVER'] === 'rig';
/**
 * OPEN FINDINGS OF THE COMPARISON's LAW IN THE DOCKING SCENES (builder 19; ruling 4 of request netcode-client-17: to the lead with
 * their first ticks in the hand-off's STATE, NOT explained here), held at the most measured this round so that they cannot grow
 * unseen, per settled tick of a pilot's flight: (F2) a member followed through a contact BEYOND THE TOLERANCE THE ISLAND NAMES FOR
 * IT in velocity (1.3e-3 m/s against 2e-4 at `i2@112588904017` on the harness, 1.65e-3 at `i1@112588904014` on the rig; 53 to 57
 * ticks a flight on the harness); (F5) a seat's navball reference "orbit" | "surface" after the hard dock (15 ticks); (F7) the
 * tick of Ann's own undock's stamp, the replica's ring holding the parted pair where the server's record holds it mated (1 tick).
 * On the rig every tick is hashed: the counts are larger (the most read there 520, with the comparison of this round's first
 * overlay).
 */
export const OPEN_DOCK: { most: number; finding: string } = ON_RIG
  ? { most: 600, finding: 'F2/F5/F7 on the rig (builder 19)' }
  : { most: 160, finding: 'F2/F5/F7 on the harness (builder 19; the most read: 147, compact, 529bd4a1)' };

/** What a docking scene reads of a server, beside what every world reads: the harness's own and the rig both are one. */
export type DockServer = WorldServer & Pick<InProcessServer, 'addScenarioCraft' | 'host' | 'u' | 'events'> & { feed: Pick<InProcessServer['feed'], 'entersOf'> };
export type DockWorld = World<DockServer>;

export const keyOf = (v: VesselSnapshot, instanceId: string): string => {
  const p = v.parts.find((x) => x.instanceId === instanceId)!;
  return `${p.craftId}/${p.instanceId}`;
};

/** The point of the part of that instance id (its origin) about the body, in a snapshot's vessel. */
export const pointOf = (v: VesselSnapshot, instanceId: string): { x: number; y: number; z: number } | null => {
  const p = v.parts.find((x) => x.instanceId === instanceId);
  return p ? v3.add(v.r, quat.rotate(v.q, p.localPos)) : null;
};

/** The mated pair flown by Ann behind `annProfile` (150 ms by default); `owners`: of each craft of the pair (the ferry, then its target), Ann's where not named; `rules`: the universe's (its default where not given). */
export async function matedPair(defs: DefLibrary, target: 'buoy' | 'station', owners?: readonly string[], annProfile: ProfileName = 'rtt150', rules?: UniverseRules): Promise<{ world: DockWorld; bot: Bot; lib: DefLibrary; scenario: ScenarioDef; vesselId: string }> {
  const tandem = tandemLibrary(defs, target);
  const scenario = tandem.scenario;
  const lib: DefLibrary = { ...tandem.lib, scenarios: { ...tandem.lib.scenarios, [scenario.id]: scenario } };
  let world: DockWorld;
  if (ON_RIG) {
    const rig = await World.on({ scenario: scenario.id, defs: lib, ...(rules ? { rules } : {}) }, makeShardRig);
    await rig.server.start();
    world = rig;
  } else world = await World.create({ scenario: scenario.id, defs: lib, ...(rules ? { rules } : {}) });
  const craft = await world.server.addScenarioCraft(scenario.id, 'ann', { seated: false, ...(owners ? { owners } : {}) });
  // THE TARGET'S PORT IS ARMED IN THE START, ITS OWNER'S ACT (contact-docking's c5b034cf, craft
  // sovereignty: a pilot arms only a port of the craft her seat sits in, and the ferry's pilot sits in the ferry):
  // `armTargetPort` on the vessel as it is entered, before anything steps or is sent.
  armTargetPort({ island: { members: [{ vessel: craft.vessel }] } });
  const bot = world.addBot('ann', profileOf(annProfile, 3));
  await world.seat(bot, craft.vesselId);
  return { world, bot, lib, scenario, vesselId: craft.vesselId };
}

/**
 * THE HARD DOCK, FLOWN BY A SCRIPTED PILOT WITH NO TARGET SAS MODE (request contact-docking-3 keeps the docking
 * pilot's flight skipped): the SAS holds the ferry's attitude and the thrusters' translation levers alone fly it.
 * The ferry undocks from the mated pair (the ports' spring pushes the two apart along the ports' axis, which the
 * mated pair's axis is: nothing turns them), lets the two ports drift apart until their cooldown is over and
 * their origins are `OPEN` apart, comes back along its nose at `CLOSING` (inside the type C band of 0.03 to
 * 0.30 m/s), held there by the levers until the latches take it; at the hard dock it lets go, `STAY` seconds
 * later it undocks again and stands off.
 */
export const OPEN = 1.5;
export const CLOSING = 0.08;
export const STAY = 2;

export interface DockFlight {
  phase: 'mated' | 'away' | 'back' | 'captured' | 'docked' | 'stayed' | 'left';
  phases: string[];
  undocks: { ok: boolean; reason?: string }[];
  /** At the capture: the distance between the two ports' origins, m, the closing speed, m/s, and the instrument's roll, degrees. */
  atCapture: { gap: number; closing: number; rollDeg: number | null } | null;
}

const clamp = (x: number, lo = -1, hi = 1): number => (x < lo ? lo : x > hi ? hi : x);
/** The docking pilot's roll (src/pilot/dockingPilot.ts): the rate asked per radian of error, the largest rate, rad/s, and the rate error that is full lever. */
const ROLL_GAIN = 0.4;
const ROLL_RATE_MAX = 4 * DEG;
const ROLL_LEVER_FULL = 2 * DEG;

export function dockAgainPilot(flight: DockFlight): NonNullable<Bot['pilot']> {
  let stayed = 0;
  const go = (p: DockFlight['phase']): void => {
    flight.phase = p;
    flight.phases.push(p);
  };
  return (s, commands) => {
    const still = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };
    const own = s.vessels.find((v) => v.id === s.activeVesselId);
    if (!own) return still;
    const state = own.parts.find((p) => p.instanceId === FERRY_PORT)?.modules.find((m): m is DockingPortState => m.type === 'dockingPort')?.state;
    if (flight.phase === 'mated') {
      commands.setRcsEnabled(true);
      commands.setSasEnabled(true);
      const key = keyOf(own, FERRY_PORT);
      // (Control from the port: the docking instrument reads the roll to the nearest step of the pair, which the mated pair is not at.)
      commands.setControlPoint!(key);
      // (Her own port only: the target's is its owner's, armed in the start, `matedPair`.)
      commands.armPort!(key, true);
      flight.undocks.push(commands.undock!(key));
      go('away');
      return still;
    }
    if (flight.phase === 'captured' || flight.phase === 'docked') {
      if (state === 'hard' && flight.phase === 'captured') go('docked');
      // (The undock after the stay is the helm's: `undockAgain` of docking.test.ts.)
      if (flight.phase === 'docked' && (stayed += 1 / 30) >= STAY) go('stayed');
      return still;
    }
    if (flight.phase === 'stayed' || flight.phase === 'left') return still;
    const other = s.vessels.find((v) => v.id !== own.id && v.parts.some((p) => p.instanceId === STATION_PORT));
    const mine = pointOf(own, FERRY_PORT);
    const theirs = other ? pointOf(other, STATION_PORT) : null;
    if (!other || !mine || !theirs) return still;
    const gap = v3.dist(mine, theirs);
    const n = v3.normalize(v3.sub(theirs, mine));
    const closing = v3.dot(v3.sub(own.v, other.v), n);
    // THE ROLL TO THE NEAREST STEP OF THE PAIR (a capture outside it is refused, 'roll'): by the docking instrument, the station's port targeted.
    const peer = keyOf(other, STATION_PORT);
    const t = s.readouts.target?.ref;
    if (t?.kind !== 'port' || t.portId !== peer || t.vesselId !== other.id) commands.setTarget({ kind: 'port', vesselId: other.id, portId: peer });
    const dk = s.readouts.docking;
    const rollRate = own.w.y;
    const roll = dk ? (Math.abs(dk.rollDeg) < 0.3 && Math.abs(rollRate) < 0.05 * DEG ? 0 : clamp((clamp(ROLL_GAIN * dk.rollDeg * DEG, -ROLL_RATE_MAX, ROLL_RATE_MAX) - rollRate) / ROLL_LEVER_FULL)) : 0;
    const rolled = dk !== null && Math.abs(dk.rollDeg) < 1 && Math.abs(rollRate) < 0.1 * DEG;
    if (flight.phase === 'away') {
      // (The ports cool down after an undock: neither captures for the rules' cooldown time or until the faces are the cooldown distance apart.)
      if (gap > OPEN && state !== 'cooldown' && rolled) go('back');
      return { ...still, roll };
    }
    // 'back': along the nose at the closing speed wanted, held there by the levers; the latches end it.
    if (state === 'soft' || state === 'hard') {
      flight.atCapture ??= { gap, closing, rollDeg: dk?.rollDeg ?? null };
      commands.setSasEnabled(false);
      go('captured');
      return still;
    }
    const error = CLOSING - closing;
    return { ...still, roll, translate: { x: 0, y: Math.abs(error) < 0.005 ? 0 : clamp(error / 0.04), z: 0 } };
  };
}

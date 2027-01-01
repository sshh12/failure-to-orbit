/**
 * WHETHER A MEMBER IS INTEGRATED: its own state, its pilot's levers, another member near it, or a turn that a rails advance would
 * freeze.
 */
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { awaitsLaw } from '../control/stations';
import { integrationCause as vesselIntegrationCause, needsIntegration as vesselNeedsIntegration } from '../vessel';
import { canTurnCoasting, leversAnswered } from '../modules';
import { SAS_TRACK_ERROR } from './advance';
import type { IntegrationCause } from './api';
import { IslandEnv } from './environment';
import { dueInputMayStep } from './inputs';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { envAt, inBci } from './reference';
import { controlsOf, profilesOf, sasHoldDirection, seatFor } from './seats';

/** In real time a piloted coast is stepped until the nose is this close to the direction the SAS holds (rad), at this rate at most (rad/s: the direction itself turns with the orbit). */
const SETTLED_ERROR = 0.3 * DEG;

const SETTLED_DIRECTION_RATE = 0.2 * DEG;

/** The same for a stability hold: the turn has stopped, rad/s. */
const SETTLED_RATE = 0.05 * DEG;

export function memberMustIntegrate(island: IslandImpl, rec: Rec, env: IslandEnv, ut: number): boolean {
  const v = rec.vessel;
  if (rec.forceIntegrate || rec.nearOther) return true;
  if (inBci(island, rec, ut, () => vesselNeedsIntegration(v, env))) return true;
  const seat = seatFor(island, rec);
  return seat !== null && v.hold?.kind !== 'clamps' && v.hold?.kind !== 'fixed' && leversAnswered(v, seat.controls) !== null;
}

export function integrationCause(island: IslandImpl, vesselId: string): IntegrationCause | null {
  const rec = island.rec(vesselId);
  // (An Armed member is on its conic. The rules are those of `memberMustIntegrate`, each with its name.)
  if (!rec || rec.armedAt >= 0) return null;
  const v = rec.vessel;
  const ut = island.ut;
  const env = envAt(island, rec, ut);
  const own = inBci(island, rec, ut, () => vesselIntegrationCause(v, env));
  if (own !== null) return own;
  if (rec.nearOther) return 'margin';
  if (rec.forceIntegrate) return 'entry';
  const seat = seatFor(island, rec);
  return seat !== null && v.hold?.kind !== 'clamps' && v.hold?.kind !== 'fixed' ? leversAnswered(v, seat.controls) : null;
}

export function mustIntegrate(island: IslandImpl): boolean {
  // An input that is due and not applied yet may start a burn: the next step applies it and then knows. ONE THAT WILL
  // BE REFUSED FORCES NO STEP: a rails advance applies it (refuses it, told as ever).
  if (dueInputMayStep(island)) return true;
  for (const rec of island.active) if (memberMustIntegrate(island, rec, envAt(island, rec, island.ut), island.ut) || turning(island, rec) || leverWaits(island, rec) || pedalWaits(island, rec)) return true;
  return false;
}

/**
 * The lever stands elsewhere than on the vessel, which takes it over as it is stepped. A sample that comes a moment after its tick finds an
 * island at rest (on its clamps, coasting) past the step it would have made: it makes one now, or the lever would be told where it was.
 */
function leverWaits(island: IslandImpl, rec: Rec): boolean {
  const asked = controlsOf(island, rec).throttle;
  return rec.vessel.throttle !== (asked > 0 ? Math.min(1, asked) : 0);
}

/**
 * Somebody pushes a stick or a pedal of a member asleep. One sample makes one step, and between two control ticks the station's law has not
 * heard it by then: the member is stepped as long as it is pushed, and is awake with the next control tick if that moves it.
 */
const pedalWaits = (island: IslandImpl, rec: Rec): boolean => rec.vessel.hold?.kind === 'asleep' && awaitsLaw(rec.vessel, profilesOf(island));

/**
 * The pilot or the SAS is turning a coasting member. A rails advance freezes the attitude, so in real time such a
 * member is stepped; it stays on its conic meanwhile and nothing of its orbit is integrated (`stepMember`), which is
 * why `integrationCause` names none. Only an island that is told its clock's rate can tell real time from a warp
 * (`canonicalCut`); a session that steps every tick of real time anyway does not need the rule.
 */
function turning(island: IslandImpl, rec: Rec): boolean {
  if (!island.canonicalCut || island.rate > island.deps.rules.time.physicsWarpMax) return false;
  const seat = seatFor(island, rec);
  const v = rec.vessel;
  if (!seat || v.hold !== null || !v.crewAlive || !canTurnCoasting(v)) return false;
  const c = seat.controls;
  if (c.pitch !== 0 || c.yaw !== 0 || c.roll !== 0) return true;
  if (!v.sas.enabled) return false;
  const rate = v3.len(v.w);
  const dir = sasHoldDirection(island, rec, seat, island.ut);
  if (dir === null) return rate > SETTLED_RATE;
  const error = v3.angle(quat.rotate(v.q, { x: 0, y: 1, z: 0 }), dir);
  // (Once the coast has frozen the attitude to the direction it follows it by itself.)
  return island.railsWarp && rec.trackHold ? error > SAS_TRACK_ERROR : error > SETTLED_ERROR || rate > SETTLED_DIRECTION_RATE;
}

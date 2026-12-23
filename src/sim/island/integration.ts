/**
 * WHETHER A MEMBER IS INTEGRATED: its own state, its pilot's levers, another member near it, or a turn that a rails advance would
 * freeze.
 */
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { canTurnCoasting, rcsTranslationActive } from '../control/allocation';
import { integrationCause as vesselIntegrationCause, needsIntegration as vesselNeedsIntegration, type Vessel } from '../vessel';
import { SAS_TRACK_ERROR } from './advance';
import type { IntegrationCause } from './api';
import { IslandEnv } from './environment';
import { dueInputMayStep } from './inputs';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { envAt, inBci } from './reference';
import { sasHoldDirection, seatFor } from './seats';

/** In real time a piloted coast is stepped until the nose is this close to the direction the SAS holds (rad), at this rate at most (rad/s: the direction itself turns with the orbit). */
const SETTLED_ERROR = 0.3 * DEG;

const SETTLED_DIRECTION_RATE = 0.2 * DEG;

/** The same for a stability hold: the turn has stopped, rad/s. */
const SETTLED_RATE = 0.05 * DEG;

function hasArmedEngine(v: Vessel): boolean {
  for (const p of v.parts) {
    for (let m = 0; m < p.modules.length; m++) {
      const ms = p.modules[m]!;
      const md = p.def.modules[m]!;
      if (ms.type === 'engine' && md.type === 'engine' && !md.fixedBurn && ms.active && !ms.flameout) return true;
    }
  }
  return false;
}

export function memberMustIntegrate(island: IslandImpl, rec: Rec, env: IslandEnv, ut: number): boolean {
  const v = rec.vessel;
  if (rec.forceIntegrate || rec.nearOther) return true;
  if (inBci(island, rec, ut, () => vesselNeedsIntegration(v, env))) return true;
  const seat = seatFor(island, rec);
  if (seat && v.hold !== 'clamps' && v.hold !== 'ground') {
    const c = seat.controls;
    if (c.throttle > 0 && hasArmedEngine(v)) return true;
    if (rcsTranslationActive(v, c.translate)) return true;
  }
  return false;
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
  if (seat && v.hold !== 'clamps' && v.hold !== 'ground') {
    if (seat.controls.throttle > 0 && hasArmedEngine(v)) return 'engine';
    if (rcsTranslationActive(v, seat.controls.translate)) return 'thrusters';
  }
  return null;
}

export function mustIntegrate(island: IslandImpl): boolean {
  // An input that is due and not applied yet may start a burn: the next step applies it and then knows. ONE THAT WILL
  // BE REFUSED FORCES NO STEP: a rails advance applies it (refuses it, told as ever).
  if (dueInputMayStep(island)) return true;
  for (const rec of island.active) if (memberMustIntegrate(island, rec, envAt(island, rec, island.ut), island.ut) || turning(island, rec)) return true;
  return false;
}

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

/**
 * THE DOCKING INSTRUMENT (`Readouts.docking`): the helm's control
 * port against the targeted port, in THE NUMBERS THE ISLAND JUDGES A CAPTURE BY. The measure is `measurePorts`
 * of src/sim/contact/capture.ts between the two port frames as the vessels stand, taken from the target port
 * (the read-out is "in the target port's frame"); the six flags are `withinEnvelope` against the pair's
 * envelope (`pairEnvelope`), exactly as `dockingHead` judges the capture at the first tick the faces are within
 * range. What a pilot flies by is what decides.
 *
 * There is a read-out when the helm's control part is a docking port AND either a port of another vessel is
 * targeted, or the own port is in a soft capture or docked (its peer is then the port the read-out is about:
 * a docked pair is one vessel, and nothing of it can be a target). Null otherwise.
 *
 * Pure over the two vessels as the view reads them: a read, like every read-out.
 */
import type { DockingPortModuleDef } from '@/core/contracts/defs';
import type { DockingReadout } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { measurePorts, meeting, portsCompatible, withinEnvelope } from '../contact/capture';
import { findPartByKey, partKeyOf, type Vessel } from '../vessel';
import type { PartRuntime } from '../vessel/types';
import type { ViewVessel } from './snapshot';
import type { TargetCraft } from './target';

/**
 * Beyond this distance between the two faces the instrument reads 'far', m. A figure of the presentation (the
 * lamps and the page of the instrument), not of the flight: no rule of the simulation reads it.
 */
export const DOCKING_INSTRUMENT_RANGE = 200;

/** The docking port module of a part with its state; null when the part has none. */
function portOf(part: PartRuntime | undefined): { def: DockingPortModuleDef; state: Extract<PartRuntime['modules'][number], { type: 'dockingPort' }> } | null {
  if (!part) return null;
  for (let m = 0; m < part.def.modules.length; m++) {
    const def = part.def.modules[m]!;
    const state = part.modules[m];
    if (def.type === 'dockingPort' && state !== undefined && state.type === 'dockingPort') return { def, state };
  }
  return null;
}

const ALL_WITHIN = { lateral: true, angle: true, roll: true, closing: true, lateralSpeed: true, rate: true } as const;
const NONE_WITHIN = { lateral: false, angle: false, roll: false, closing: false, lateralSpeed: false, rate: false } as const;

/** The read-out of a pair that is docked: the faces are on each other, and nothing is left to measure. */
function docked(ownPort: string, targetPort: string, compatible: boolean, targetArmed: boolean): DockingReadout {
  return { ownPort, targetPort, compatible, targetArmed, axial: 0, lateral: [0, 0], angleDeg: [0, 0], rollDeg: 0, closing: 0, lateralSpeed: 0, rateDegPerS: 0, within: { ...ALL_WITHIN }, phase: 'hard' };
}

/**
 * `Readouts.docking` of the focus vessel `a`. `t`, `craft`: the targeted vessel as the view reads it and the
 * target (null: none, or no vessel or port target).
 */
export function dockingReadout(a: ViewVessel, t: ViewVessel | null, craft: TargetCraft | null): DockingReadout | null {
  const v = a.vessel;
  const ownIndex = v.helm.controlPart;
  const ownPart = v.parts[ownIndex];
  const own = portOf(ownPart);
  if (!ownPart || !own) return null;
  const ownKey = partKeyOf(v, ownIndex);
  // DOCKED: the peer is a port of this very vessel.
  if (own.state.state === 'hard' && own.state.peer !== null) {
    const peerPart = v.parts[findPartByKey(v, own.state.peer.partKey)];
    const peer = portOf(peerPart);
    return docked(ownKey, own.state.peer.partKey, peer && peerPart ? portsCompatible(peerPart.def, peer.def, ownPart.def, own.def) : true, peer ? peer.state.armed : true);
  }
  if (t === null || craft === null || craft.portId === null || t.bodyId !== a.bodyId) return null;
  const tv = t.vessel;
  const targetPart = tv.parts[findPartByKey(tv, craft.portId)];
  const target = portOf(targetPart);
  if (!targetPart || !target) return null;
  const { fa: ft, fb: fo, envelope } = meeting(targetPart, target.def, ownPart, own.def);
  // The two vessels as states of ONE frame (the view's states about the body: a member's own may be offsets from
  // its island's reference orbit, and a target outside the island has none). A held target stands where it is.
  const stateOf = (e: ViewVessel): Pick<Vessel, 'q' | 'r' | 'v' | 'w'> => ({ q: e.vessel.q, r: e.r, v: e.heldOffset !== null ? v3.zero() : e.v, w: e.vessel.w });
  const m = measurePorts(stateOf(t), ft, stateOf(a), fo, envelope.rollStepDeg);
  // The target port's two lateral axes in the frame: its roll reference and the third of the triad.
  const nT = quat.rotate(tv.q, ft.n);
  const uT = quat.rotate(tv.q, ft.u);
  const wT = v3.cross(nT, uT);
  // The misalignment as a rotation vector: about which axis the own port's axis is turned away from the mated direction, by how much.
  // (Turned by half a turn exactly, TAIL FIRST, every axis across the port's turns it there and the cross product has no
  // direction: the turn is read about the target port's roll reference, so the needle shows 180 degrees and not "aligned".
  // Aligned exactly, the vector is zero.)
  const back = v3.neg(quat.rotate(v.q, fo.n));
  const turn = v3.cross(nT, back);
  const sine = v3.len(turn);
  const tilt: Vec3 = sine > 1e-12 ? v3.scale(turn, m.angle / sine) : m.angle > Math.PI / 2 ? v3.scale(uT, m.angle) : v3.zero();
  const soft = own.state.state === 'soft' && target.state.state === 'soft';
  const faces = Math.hypot(m.axial, m.lateral);
  // BEHIND THE TARGET'S FACE by more than the pair's capture range the island judges no capture (`atTheFaces` of
  // src/sim/island/docking.ts): every lamp reads out there - the envelope is a volume in front of the face, and a pilot
  // inside the station is not told she is inside it. Within the range on either side of the face the lamps are the
  // envelope's, as the island judges it.
  const judged = m.axial >= -envelope.range;
  return {
    ownPort: ownKey,
    targetPort: craft.portId,
    compatible: portsCompatible(targetPart.def, target.def, ownPart.def, own.def),
    targetArmed: target.state.armed,
    axial: m.axial,
    lateral: [v3.dot(m.lateralVec, uT), v3.dot(m.lateralVec, wT)],
    angleDeg: [v3.dot(tilt, uT) / DEG, v3.dot(tilt, wT) / DEG],
    rollDeg: m.roll / DEG,
    closing: m.closing,
    lateralSpeed: m.lateralSpeed,
    rateDegPerS: m.rate / DEG,
    within: judged ? withinEnvelope(m, envelope) : { ...NONE_WITHIN },
    phase: soft ? 'soft' : faces <= DOCKING_INSTRUMENT_RANGE ? 'approach' : 'far',
  };
}

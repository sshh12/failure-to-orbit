/**
 * THE CONTROL STATE OF A HELM ON THE WIRE, AND BACK: the one rule a server and a
 * client must make alike. A server states the control state of a member in the wire's units (`wireControlsOf`:
 * in keys, deltas and control frames); a replica turns the state of another pilot's vessel back into the inputs
 * of that vessel's helm (`inputsOfControlState`) and an island's stage or legs event back into the helm's
 * command (`inputOfCommandEvent`); both take a pilot's levers from wire units with `controlsOfWire`.
 *
 * They read the island, its members and the wire's types, and nothing of a universe's directory: they stand
 * here so that src/client (which may import src/core, src/sim and src/net, and never src/universe) and
 * src/universe import ONE set (they were stated in src/universe/messages.ts and
 * again in src/client/net/wire.ts, with a test that held the two equal). src/universe/messages.ts re-exports
 * them under the same names.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import { TICKS_PER_SECOND, type WireControls, type WireControlState } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { legsDeployed } from '../vessel';
import type { Island, IslandInput, IslandMember } from './api';

const TPS = TICKS_PER_SECOND;
const f32 = Math.fround;
const axis = (x: number): number => Math.max(-127, Math.min(127, Math.round(x * 127)));

/**
 * The applied control state of a member as island frames carry it: the helm's latched controls, SAS and RCS.
 * The hold direction of a vessel with a helm is the SEAT's (what its pilot gave; null when it gave none: the
 * island computes the direction of a prograde, normal or radial hold from the state on both sides), so a
 * replica that gives the helm this state as inputs has the server's seat to the bit.
 */
export function wireControlsOf(island: Island, m: IslandMember): WireControlState {
  const v = m.vessel;
  const seat = m.pilot !== null ? island.seatOf(m.pilot) : null;
  const c = seat?.controls ?? v.appliedControls;
  const hold = seat ? seat.sasHold : v.sas.holdDir;
  return {
    throttle: Math.max(0, Math.min(255, Math.round(c.throttle * 255))),
    pitch: axis(c.pitch),
    yaw: axis(c.yaw),
    roll: axis(c.roll),
    tx: axis(c.translate.x),
    ty: axis(c.translate.y),
    tz: axis(c.translate.z),
    sasEnabled: v.sas.enabled,
    rcsEnabled: v.rcsEnabled,
    fineControl: v.fineControl,
    sasMode: v.sas.mode,
    sasHold: hold ? { x: f32(hold.x), y: f32(hold.y), z: f32(hold.z) } : null,
    velocityReference: seat?.reference ?? 'orbit',
  };
}

/** A pilot's levers as the island latches them, from wire units: the one conversion a gateway and a replica both make. */
export function controlsOfWire(c: WireControls): ControlInputs {
  return { pitch: c.pitch / 127, yaw: c.yaw / 127, roll: c.roll / 127, translate: { x: c.tx / 127, y: c.ty / 127, z: c.tz / 127 }, throttle: c.throttle / 255 };
}

/**
 * FOR A REPLICA: the inputs of the helm of `vesselId` that make the control state a key or a delta reports for
 * that member at `tick` (the levers and the hold direction always; the velocity reference, SAS, its mode, RCS
 * and fine control where the replica's member differs). The replica applies them, in this order, when it stands
 * at `tick`, after the operations of that stamp; a state it holds already changes nothing. Empty for a member
 * without a helm.
 */
export function inputsOfControlState(island: Island, vesselId: string, state: WireControlState, tick: number): IslandInput[] {
  const m = island.member(vesselId);
  const pilot = m ? m.pilot : null;
  const seat = pilot !== null ? island.seatOf(pilot) : null;
  if (!m || pilot === null || !seat) return [];
  const v = m.vessel;
  const stamp = { tick, accountId: pilot, seq: 0, vesselId };
  const out: IslandInput[] = [];
  if (v.sas.enabled !== state.sasEnabled) out.push({ ...stamp, kind: 'command', command: { kind: 'sas', on: state.sasEnabled } });
  if (v.sas.mode !== state.sasMode) out.push({ ...stamp, kind: 'command', command: { kind: 'sasMode', mode: state.sasMode } });
  if (v.rcsEnabled !== state.rcsEnabled) out.push({ ...stamp, kind: 'command', command: { kind: 'rcs', on: state.rcsEnabled } });
  if (v.fineControl !== state.fineControl) out.push({ ...stamp, kind: 'command', command: { kind: 'fineControl', on: state.fineControl } });
  if (seat.reference !== state.velocityReference) out.push({ ...stamp, kind: 'reference', reference: state.velocityReference });
  out.push({ ...stamp, kind: 'controls', controls: controlsOfWire(state), sasHold: state.sasHold ? { ...state.sasHold } : null });
  return out;
}

/**
 * FOR A REPLICA: the command of a member's helm that an island event tells of, or null. `stageFired` is the
 * helm's stage command and `legsToggled` its legs command (nothing else makes either event); each is applied
 * at the event's instant, once: null when the replica's member has fired that stage, or has its legs as the
 * event says (its own pilot's command, or an input the island it was sent already held).
 */
export function inputOfCommandEvent(island: Island, event: SimEvent): IslandInput | null {
  if (event.type !== 'stageFired' && event.type !== 'legsToggled') return null;
  const m = island.member(event.vesselId);
  const pilot = m ? m.pilot : null;
  if (!m || pilot === null) return null;
  const v = m.vessel;
  const stamp = { tick: Math.round(event.ut * TPS), accountId: pilot, seq: 0, vesselId: v.id };
  if (event.type === 'stageFired') {
    const craft = v.crafts[v.helm.craft];
    return !craft || craft.nextStage > event.stageIndex ? null : { ...stamp, kind: 'command', command: { kind: 'stage' } };
  }
  return legsDeployed(v) === event.deployed ? null : { ...stamp, kind: 'command', command: { kind: 'legs' } };
}

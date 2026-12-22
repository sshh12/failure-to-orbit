/**
 * The conversions a predicting replica and a gateway must make THE SAME WAY
 * (docs/handoff/universe-directory.md 0.A): a pilot's levers between `ControlInputs` and the wire's units, the
 * inputs that make a reported control state, and the helm command an island event tells of.
 *
 * `controlsOfWire`, `inputsOfControlState` and `inputOfCommandEvent` are the functions of the same names in
 * src/universe/messages.ts, which the client may not import (tools/dev/boundaries.test.ts: src/client imports
 * src/core, src/sim and src/net only). They are stated again here, and `tests/unit/client/wire.test.ts` holds
 * the two sets equal on every field; request universe-directory-12 asks for one home both sides may import.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import { TICKS_PER_SECOND, type WireControls, type WireControlState } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { Vec3 } from '@/core/math/vec3';
import type { Island, IslandInput } from '@/sim/island';
import { legsDeployed } from '@/sim/vessel';

/**
 * An axis on the i8 grid. NEVER -0: a lever a hair below zero rounds to -0, the wire's byte decodes to +0 at the
 * server, and a replica that latched -0 is not the server's island to the bit (the same flight, another hash:
 * found by the mission pilot's ascent over the wire, whose first pitch lever was -0.0004).
 */
const axis = (x: number): number => (Number.isFinite(x) ? Math.max(-127, Math.min(127, Math.round(x * 127))) + 0 : 0);

/** A pilot's levers in wire units (what an `input` sample carries): axes on the i8 grid, the throttle on the u8 grid. */
export function wireOfControls(c: ControlInputs): WireControls {
  return {
    throttle: Number.isFinite(c.throttle) ? Math.max(0, Math.min(255, Math.round(c.throttle * 255))) : 0,
    pitch: axis(c.pitch),
    yaw: axis(c.yaw),
    roll: axis(c.roll),
    tx: axis(c.translate.x),
    ty: axis(c.translate.y),
    tz: axis(c.translate.z),
  };
}

/** A pilot's levers as the island latches them, from wire units. */
export function controlsOfWire(c: WireControls): ControlInputs {
  return { pitch: c.pitch / 127, yaw: c.yaw / 127, roll: c.roll / 127, translate: { x: c.tx / 127, y: c.ty / 127, z: c.tz / 127 }, throttle: c.throttle / 255 };
}

/** A hold direction as the wire carries it: float32 values (the server's seat holds exactly these). */
export function wireHold(hold: Vec3 | null): Vec3 | null {
  return hold ? { x: Math.fround(hold.x), y: Math.fround(hold.y), z: Math.fround(hold.z) } : null;
}

export function sameWireControls(a: WireControls, b: WireControls): boolean {
  return a.throttle === b.throttle && a.pitch === b.pitch && a.yaw === b.yaw && a.roll === b.roll && a.tx === b.tx && a.ty === b.ty && a.tz === b.tz;
}

export function sameHold(a: Vec3 | null, b: Vec3 | null): boolean {
  return a === null ? b === null : b !== null && a.x === b.x && a.y === b.y && a.z === b.z;
}

/**
 * The inputs of the helm of `vesselId` that make the control state a key or a delta reports for that member
 * at `tick`. The replica applies them, in this order, when it stands at `tick`, after the operations of that
 * stamp; a state it holds already changes nothing. Empty for a member without a helm.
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
 * The command of a member's helm that an island event tells of, or null: `stageFired` is the helm's stage
 * command and `legsToggled` its legs command. Null when the replica's member has fired that stage, or has its
 * legs as the event says.
 */
export function inputOfCommandEvent(island: Island, event: SimEvent): IslandInput | null {
  if (event.type !== 'stageFired' && event.type !== 'legsToggled') return null;
  const m = island.member(event.vesselId);
  const pilot = m ? m.pilot : null;
  if (!m || pilot === null) return null;
  const v = m.vessel;
  const stamp = { tick: Math.round(event.ut * TICKS_PER_SECOND), accountId: pilot, seq: 0, vesselId: v.id };
  if (event.type === 'stageFired') {
    const craft = v.crafts[v.helm.craft];
    return !craft || craft.nextStage > event.stageIndex ? null : { ...stamp, kind: 'command', command: { kind: 'stage' } };
  }
  return legsDeployed(v) === event.deployed ? null : { ...stamp, kind: 'command', command: { kind: 'legs' } };
}

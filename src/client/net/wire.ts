/**
 * A pilot's levers in the wire's units. What a server and a replica must make of them alike is the island's
 * (src/sim/island/wire.ts), and handed on here.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { WireControls } from '@/core/contracts/net';
import { directionOf, directionSteps } from '@/core/controls/bind';
import type { Vec3 } from '@/core/math/vec3';

export { controlsOfWire, inputOfCommandEvent, inputsOfControlState } from '@/sim/island';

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

/** A hold direction as a station keeps it and the wire carries it: float32 values of the nearest way a channel can say. */
export function wireHold(hold: Vec3 | null): Vec3 | null {
  const out = { x: 0, y: 0, z: 0 };
  return hold !== null && directionOf(directionSteps(hold), out) ? { x: Math.fround(out.x), y: Math.fround(out.y), z: Math.fround(out.z) } : null;
}

export function sameWireControls(a: WireControls, b: WireControls): boolean {
  return a.throttle === b.throttle && a.pitch === b.pitch && a.yaw === b.yaw && a.roll === b.roll && a.tx === b.tx && a.ty === b.ty && a.tz === b.tz;
}

export function sameHold(a: Vec3 | null, b: Vec3 | null): boolean {
  return a === null ? b === null : b !== null && a.x === b.x && a.y === b.y && a.z === b.z;
}

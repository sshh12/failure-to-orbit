/**
 * Scenes of the docking tests: two craft of the fleet with a pair of ports face to face at a stated measure
 * (gap, lateral offset, misalignment, roll, closing speed, lateral speed, relative rate), by construction of
 * the second craft's pose and rates from the first craft's port frame.
 */
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { measurePorts, pairEnvelope, portFrame, type PortMeasure } from '@/sim/contact/capture';
import type { Island } from '@/sim/island';
import { portsOf, type PortRef } from '@/sim/island/docking';
import { armPort } from '@/sim/modules/dockingPortState';
import type { Vessel } from '@/sim/vessel';
import { islandAt, type Setup } from '../sim-island/helpers';
import { craft, FERRY, lowOrbit, STATION, type Orbit } from './scenes';

/** What stands between two ports, as a scene states it. Angles in degrees, the roll as the angle from the first port's reference to the second's. */
export interface Meeting {
  gap: number;
  lateral: number;
  angleDeg: number;
  rollDeg: number;
  closing: number;
  lateralSpeed: number;
  rateDegPerS: number;
}

/** The port of a vessel on the part of that instance id (its first port module). */
export function portOf(v: Vessel, instanceId: string): PortRef {
  const i = v.parts.findIndex((p) => p.instanceId === instanceId);
  const port = portsOf(v).find((p) => p.part === i);
  if (!port) throw new Error(`"${v.id}" has no docking port on a part "${instanceId}"`);
  return port;
}

/** Arm the port of a part (the owner's command, by value). */
export function arm(v: Vessel, instanceId: string): PortRef {
  const port = portOf(v, instanceId);
  armPort(v, port.part, true);
  return port;
}

const rotAbout = (axis: Vec3, angle: number, x: Vec3): Vec3 => quat.rotate(quat.fromAxisAngle(axis, angle), x);

/**
 * Put vessel `b` where its port `pb` meets port `pa` of vessel `a` as `m` states: `b`'s face point `gap` out
 * along `a`'s axis and `lateral` along `a`'s roll reference; `b`'s axis opposed to `a`'s but for `angleDeg`
 * about `a`'s roll reference; `b`'s reference turned `rollDeg` about `a`'s axis; `b`'s port point moving
 * toward `a`'s face at `closing` and sideways (along the third axis) at `lateralSpeed`; `b` turning at
 * `rateDegPerS` about `a`'s roll reference against `a`.
 */
export function meet(a: Vessel, pa: PortRef, b: Vessel, pb: PortRef, m: Meeting): void {
  const fa = portFrame(a.parts[pa.part]!, pa.def);
  const fb = portFrame(b.parts[pb.part]!, pb.def);
  const nA = quat.rotate(a.q, fa.n);
  const uA = quat.rotate(a.q, fa.u);
  const wA = v3.cross(nA, uA);
  // B's port frame as it must stand: the roll about A's axis first, then the tilt about A's reference.
  const tilt = (x: Vec3): Vec3 => rotAbout(uA, m.angleDeg * DEG, x);
  const nB = tilt(v3.neg(nA));
  const uB = tilt(rotAbout(nA, m.rollDeg * DEG, uA));
  const target = quat.fromBasis(uB, v3.cross(nB, uB), nB);
  const local = quat.fromBasis(fb.u, v3.cross(fb.n, fb.u), fb.n);
  b.q = quat.normalize(quat.mul(target, quat.conj(local)));
  const face = v3.add(v3.add(a.r, quat.rotate(a.q, fa.pos)), v3.add(v3.scale(nA, m.gap), v3.scale(uA, m.lateral)));
  const arm = quat.rotate(b.q, fb.pos);
  b.r = v3.sub(face, arm);
  const omega = v3.add(quat.rotate(a.q, a.w), v3.scale(uA, m.rateDegPerS * DEG));
  b.w = quat.rotateInv(b.q, omega);
  // The velocity of B's port point: that of A's material there, the closing along -nA, the lateral along the third axis.
  const armA = v3.sub(face, a.r);
  const there = v3.add(a.v, v3.cross(quat.rotate(a.q, a.w), armA));
  const point = v3.add(there, v3.add(v3.scale(nA, -m.closing), v3.scale(wA, m.lateralSpeed)));
  b.v = v3.sub(point, v3.cross(omega, arm));
}

export interface DockScene {
  island: Island;
  a: Vessel;
  b: Vessel;
  pa: PortRef;
  pb: PortRef;
  orbit: Orbit;
}

/** The middle of a pair of ports' envelope: 5 cm apart, aligned, closing in the middle of the band. */
export function middle(pa: PortRef, pb: PortRef): Meeting {
  const e = pairEnvelope(pa.def, pb.def);
  return { gap: 0.05, lateral: 0, angleDeg: 0, rollDeg: 0, closing: (e.minClosing + e.maxClosing) / 2, lateralSpeed: 0, rateDegPerS: 0 };
}

/**
 * A station at the orbit's point and a second craft at one of its ports: 'c' = the ferry's port at the
 * station's first side port (two type C ports); 'h' = a second station's forward port at the first one's
 * forward port (two type H ports). Both ports armed. `at(m)` places the second craft; the scene's island has
 * both as members, the station first.
 */
export function dockScene(s: Setup, type: 'c' | 'h', m: (pa: PortRef, pb: PortRef) => Meeting, orbit: Orbit = lowOrbit(s.defs, 'earth', 400e3), bodyId = 'earth'): DockScene {
  const island = islandAt(s, bodyId);
  const a = craft(s.defs, STATION, 'station', orbit, v3.zero());
  // (Both ids sort after 'station': the station is the island's anchor before and after a dock, and no change of the
  // reference orbit lies between two readings of a momentum in the island's frame.)
  const b = craft(s.defs, type === 'c' ? FERRY : STATION, type === 'c' ? 'visitor' : 'station-2', orbit, { x: 0, y: 0, z: 40 });
  const pa = arm(a, type === 'c' ? 'sc-c-port-1' : 'sc-fwd-port');
  const pb = arm(b, type === 'c' ? 'sc-port' : 'sc-fwd-port');
  meet(a, pa, b, pb, m(pa, pb));
  island.add(a);
  island.add(b);
  return { island, a, b, pa, pb, orbit };
}

/** The measure between the scene's two ports as the vessels stand. */
export function measureOf(sc: { a: Vessel; b: Vessel; pa: PortRef; pb: PortRef }): PortMeasure {
  return measurePorts(sc.a, portFrame(sc.a.parts[sc.pa.part]!, sc.pa.def), sc.b, portFrame(sc.b.parts[sc.pb.part]!, sc.pb.def), pairEnvelope(sc.pa.def, sc.pb.def).rollStepDeg);
}

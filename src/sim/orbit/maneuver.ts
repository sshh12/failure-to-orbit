/**
 * Maneuver nodes: node frame and inertial delta-v. How an engine makes the push: src/sim/nav/burn.ts.
 *
 * Node frame at the pre-node state (r, v) in BCI of the patch body:
 *   prograde = v/|v|,  normal = (r x v)/|r x v|,  radial = prograde x normal (outward for a circular orbit).
 * Unit vectors are formed before crossing so a nearly radial velocity keeps full precision.
 */
import type { ManeuverNode } from '../../core/contracts/sim';
import { v3, type Vec3 } from '../../core/math/vec3';

export interface NodeFrame {
  prograde: Vec3;
  normal: Vec3;
  radial: Vec3;
}

/** Node frame of a state. Degenerate inputs (v = 0 or v parallel to r) get a deterministic orthonormal frame. */
export function nodeFrame(r: Vec3, v: Vec3): NodeFrame {
  const rHat = v3.normalize(r);
  const prograde = v3.len(v) > 0 ? v3.normalize(v) : rHat;
  let normal = v3.cross(rHat, prograde);
  normal = v3.len(normal) > 1e-12 ? v3.normalize(normal) : v3.anyOrthogonal(prograde);
  return { prograde, normal, radial: v3.cross(prograde, normal) };
}

/** Delta-v of a node in BCI axes, evaluated on the pre-node state (r, v) at node.ut. */
export function nodeDeltaVInertial(dv: ManeuverNode['dv'], r: Vec3, v: Vec3): Vec3 {
  const f = nodeFrame(r, v);
  return {
    x: f.prograde.x * dv.prograde + f.normal.x * dv.normal + f.radial.x * dv.radial,
    y: f.prograde.y * dv.prograde + f.normal.y * dv.normal + f.radial.y * dv.radial,
    z: f.prograde.z * dv.prograde + f.normal.z * dv.normal + f.radial.z * dv.radial,
  };
}

/** Components of an inertial delta-v vector in the node frame of (r, v). */
export function deltaVInNodeFrame(dvInertial: Vec3, r: Vec3, v: Vec3): ManeuverNode['dv'] {
  const f = nodeFrame(r, v);
  return { prograde: v3.dot(dvInertial, f.prograde), normal: v3.dot(dvInertial, f.normal), radial: v3.dot(dvInertial, f.radial) };
}
